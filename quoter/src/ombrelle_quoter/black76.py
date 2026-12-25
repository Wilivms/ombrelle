"""Black-76 prices and Greeks (undiscounted: USDC rates are taken as zero for
expiries of days, so the forward equals the oracle spot).

Units: F, K in USD per unit of underlying; T in years (365-day, crypto trades
every day); sigma annualised. Vega is per 1.00 of vol, theta per year.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

SQRT2 = math.sqrt(2.0)
INV_SQRT_2PI = 1.0 / math.sqrt(2.0 * math.pi)
YEAR_SECS = 365.0 * 86400.0


def ncdf(x: float) -> float:
    return 0.5 * math.erfc(-x / SQRT2)


def npdf(x: float) -> float:
    return INV_SQRT_2PI * math.exp(-0.5 * x * x)


@dataclass(frozen=True)
class Greeks:
    price: float
    delta: float
    gamma: float
    vega: float
    theta: float

    def __add__(self, o: "Greeks") -> "Greeks":
        return Greeks(self.price + o.price, self.delta + o.delta, self.gamma + o.gamma, self.vega + o.vega, self.theta + o.theta)

    def __neg__(self) -> "Greeks":
        return Greeks(-self.price, -self.delta, -self.gamma, -self.vega, -self.theta)

    def __sub__(self, o: "Greeks") -> "Greeks":
        return self + (-o)

    def scale(self, k: float) -> "Greeks":
        return Greeks(self.price * k, self.delta * k, self.gamma * k, self.vega * k, self.theta * k)


ZERO = Greeks(0.0, 0.0, 0.0, 0.0, 0.0)


def black76(F: float, K: float, T: float, sigma: float, is_call: bool) -> Greeks:
    """Price and Greeks of a European option on a forward F."""
    if F <= 0 or K <= 0:
        raise ValueError("F and K must be positive")
    if T <= 0 or sigma <= 0:
        intrinsic = max(F - K, 0.0) if is_call else max(K - F, 0.0)
        itm = (F > K) if is_call else (F < K)
        delta = (1.0 if itm else 0.0) if is_call else (-1.0 if itm else 0.0)
        return Greeks(intrinsic, delta, 0.0, 0.0, 0.0)
    sd = sigma * math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sd * sd) / sd
    d2 = d1 - sd
    pdf = npdf(d1)
    if is_call:
        price = F * ncdf(d1) - K * ncdf(d2)
        delta = ncdf(d1)
    else:
        price = K * ncdf(-d2) - F * ncdf(-d1)
        delta = ncdf(d1) - 1.0
    gamma = pdf / (F * sd)
    vega = F * pdf * math.sqrt(T)
    theta = -F * pdf * sigma / (2.0 * math.sqrt(T))
    return Greeks(max(price, 0.0), delta, gamma, vega, theta)


def implied_vol(price: float, F: float, K: float, T: float, is_call: bool) -> float:
    """Implied vol by bisection (used in tests and for display)."""
    lo, hi = 1e-4, 10.0
    for _ in range(60):  # 10 / 2^60: past the precision of a float
        mid = 0.5 * (lo + hi)
        if black76(F, K, T, mid, is_call).price > price:
            hi = mid
        else:
            lo = mid
    return 0.5 * (lo + hi)
