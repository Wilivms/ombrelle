"""Raw SVI total-variance smiles.

    w(k) = a + b * (rho * (k - m) + sqrt((k - m)^2 + s^2)),  k = ln(K / F)

BTC: one SVI slice is fitted per Deribit expiry to the mark IVs of OTM options.
XLM: the same functional form with fixed shape parameters around the GARCH ATM
vol (`parametric`), because there is no XLM option market to calibrate on.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.optimize import least_squares


@dataclass(frozen=True)
class Svi:
    a: float
    b: float
    rho: float
    m: float
    s: float
    T: float  # years

    def w(self, k: float) -> float:
        d = k - self.m
        return self.a + self.b * (self.rho * d + math.sqrt(d * d + self.s * self.s))

    def vol(self, k: float) -> float:
        return math.sqrt(max(self.w(k), 1e-12) / self.T)

    def is_valid(self) -> bool:
        """Raw-SVI parameter constraints (non-negative variance, Lee wings)."""
        return (
            self.b >= 0
            and abs(self.rho) < 1
            and self.s > 0
            and self.a + self.b * self.s * math.sqrt(1 - self.rho**2) >= 0
            and self.b * (1 + abs(self.rho)) <= 4.0
        )

    def g(self, k: float) -> float:
        """Durrleman's butterfly density function; g >= 0 means no butterfly arbitrage."""
        d = k - self.m
        r = math.sqrt(d * d + self.s * self.s)
        w = self.w(k)
        w1 = self.b * (self.rho + d / r)
        w2 = self.b * self.s * self.s / r**3
        return (1 - k * w1 / (2 * w)) ** 2 - (w1 * w1 / 4) * (1 / w + 0.25) + w2 / 2


def parametric(atm_vol: float, T: float, eta: float = 0.25, rho: float = -0.25) -> Svi:
    """SVI slice with ATM total variance atm_vol^2 T and a smile whose width scales
    with the ATM standard deviation: s = atm_vol sqrt(T), b = eta atm_vol sqrt(T).
    w(0) = a + b s = atm_vol^2 T by construction."""
    sd = atm_vol * math.sqrt(T)
    b = eta * sd
    return Svi(a=sd * sd * (1 - eta), b=b, rho=rho, m=0.0, s=sd, T=T)


def fit(k: np.ndarray, iv: np.ndarray, T: float, weights: np.ndarray | None = None) -> Svi:
    """Least-squares fit of total variance to (k, iv) points of one expiry."""
    k = np.asarray(k, dtype=float)
    w_mkt = np.asarray(iv, dtype=float) ** 2 * T
    wt = np.ones_like(k) if weights is None else np.asarray(weights, dtype=float)
    atm_w = float(np.interp(0.0, np.sort(k), w_mkt[np.argsort(k)]))

    def resid(p: np.ndarray) -> np.ndarray:
        a, b, rho, m, s = p
        d = k - m
        model = a + b * (rho * d + np.sqrt(d * d + s * s))
        pen = max(0.0, -(a + b * s * math.sqrt(max(1 - rho * rho, 0.0)))) * 1e3
        return np.append((model - w_mkt) * wt / max(atm_w, 1e-9), pen)

    lo = [-atm_w * 2, 1e-6, -0.99, -1.0, 1e-4]
    hi = [atm_w * 2 + 1e-6, 4.0 / (1 + 0.99), 0.99, 1.0, 2.0]
    best = None
    for rho0 in (-0.3, 0.0, 0.3):
        for s0 in (0.05, 0.2):
            x0 = [atm_w * 0.5, max(atm_w, 1e-4) / max(s0, 1e-3) * 0.5, rho0, 0.0, s0]
            x0 = [min(max(x, l + 1e-9), h - 1e-9) for x, l, h in zip(x0, lo, hi)]
            res = least_squares(resid, x0=x0, bounds=(lo, hi), method="trf", max_nfev=4000)
            if best is None or res.cost < best.cost:
                best = res
    a, b, rho, m, s = (float(x) for x in best.x)
    return Svi(a=a, b=b, rho=rho, m=m, s=s, T=T)
