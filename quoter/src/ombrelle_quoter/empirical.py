"""XLM priced from what XLM really did, with no volatility model (Mistral, DECISIONS E25).

For a tenor of n days, take every past n-day return, weight recent ones more, shift them so that the average outcome
is today's price, and average the option's payoff over them. No GARCH, no smile parameters, no bell curve: fat tails
and skew are whatever the history has.

No arbitrage holds by construction. At one tenor all strikes are priced on one distribution. Across tenors, a longer
option takes the highest price of the shorter nodes and its own, and prices between nodes are mixed: both keep prices
convex in strike and never falling with time. Under a day, and past the last node, returns are scaled by sqrt(time).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from .black76 import black76, implied_vol

NODES = (1, 2, 3, 5, 7, 10, 14, 21, 30, 45, 70)  # days


@dataclass
class EmpiricalSurface:
    closes: list[float]  # daily, oldest first
    half_life: float = 365.0  # days: a return this old counts half
    premium: float = 0.10  # returns are widened by this much, like the reference's risk premium
    floor: float = 0.35  # never cheaper than this volatility
    asof: float = 0.0
    source: str = ""
    _nodes: list[tuple[int, np.ndarray, np.ndarray]] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        p = np.log(np.asarray(self.closes, dtype=float))
        if len(p) < 4 * NODES[-1] or not np.isfinite(p).all():
            raise ValueError(f"{len(p)} closes: at least {4 * NODES[-1]} needed")
        self._nodes = []
        for n in NODES:
            r = p[n:] - p[:-n]
            w = 0.5 ** (np.arange(len(r))[::-1] / self.half_life)
            self._nodes.append((n, r * (1.0 + self.premium), w / w.sum()))

    @staticmethod
    def _put(r: np.ndarray, w: np.ndarray, k: float, scale: float = 1.0) -> float:
        """Average put payoff per unit of forward, strike k (as a fraction of it)."""
        x = np.exp(r * scale)
        return float(w @ np.maximum(k - x / (w @ x), 0.0))

    def put(self, k: float, days: float) -> float:
        first, last = self._nodes[0], self._nodes[-1]
        if days <= first[0]:
            return self._put(first[1], first[2], k, math.sqrt(days / first[0]))
        best, prev = 0.0, first[0]
        for n, r, w in self._nodes:
            here = max(best, self._put(r, w, k))
            if days <= n:
                x = (math.sqrt(days) - math.sqrt(prev)) / (math.sqrt(n) - math.sqrt(prev)) if n > prev else 1.0
                return best + x * (here - best)
            best, prev = here, n
        return max(best, self._put(last[1], last[2], k, math.sqrt(days / last[0])))

    def vol(self, K: float, F: float, T: float) -> float:
        """The volatility that gives this price, which is what the engine takes."""
        k = K / F
        price = self.put(k, T * 365.0)
        if price <= black76(1.0, k, T, self.floor, False).price:
            return self.floor
        return max(implied_vol(price, 1.0, k, T, False), self.floor)

    def describe(self) -> dict:
        return {"model": "empirical distribution of past returns", "n_obs": len(self.closes), "half_life_days": self.half_life,
                "premium": self.premium, "floor": self.floor, "asof": self.asof, "source": self.source,
                "atm_vol": {f"{d}d": round(self.vol(1.0, 1.0, d / 365), 4) for d in (1, 7, 30, 65)}}
