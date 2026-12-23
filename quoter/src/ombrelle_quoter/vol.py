"""Vol surfaces used by the engine.

XLM: ATM vol = GARCH(1,1) forecast over the option's life, times (1 + vrp),
     floored by a minimum and by the last 24 h realised vol from Reflector;
     smile = parametric SVI shape (svi.parametric).
BTC: one SVI slice per Deribit expiry; between expiries total variance is
     interpolated linearly in time at fixed log-moneyness (no calendar
     arbitrage if the slices have none); before the first expiry the first
     slice's vol is used, after the last the last slice's vol.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from . import svi as svimod
from .black76 import YEAR_SECS
from .garch import Garch


@dataclass
class XlmSurface:
    garch: Garch
    rv_24h: float | None = None  # annualised realised vol of the last 24 h (Reflector, hourly)
    vrp: float = 0.10  # vol risk premium over the GARCH forecast
    floor: float = 0.35  # minimum ATM vol
    eta: float = 0.25
    rho: float = -0.25
    asof: float = 0.0
    source: str = ""

    def atm_vol(self, T: float) -> float:
        v = self.garch.vol(T * 365.0) * (1.0 + self.vrp)
        if self.rv_24h is not None:
            days = T * 365.0
            rv = 0.9 * self.rv_24h
            # up to 3 days the last day's realised vol is a floor; past that, total variance never drops below the
            # 3-day level (a step back down to GARCH at day 3 would make a 4-day option cheaper in total variance
            # than a 3-day one: calendar arbitrage)
            v = max(v, rv if days <= 3.0 else rv * math.sqrt(3.0 / days))
        return max(v, self.floor)

    def slice(self, T: float) -> svimod.Svi:
        return svimod.parametric(self.atm_vol(T), T, self.eta, self.rho)

    def vol(self, K: float, F: float, T: float) -> float:
        return self.slice(T).vol(math.log(K / F))

    def describe(self) -> dict:
        g = self.garch
        return {
            "model": "garch(1,1)+parametric-svi",
            "omega": g.omega, "alpha": g.alpha, "beta": g.beta, "n_obs": g.n_obs,
            "long_run_vol": math.sqrt(g.long_run_var * 365), "next_day_vol": math.sqrt(g.next_var * 365),
            "rv_24h": self.rv_24h, "vrp": self.vrp, "floor": self.floor, "eta": self.eta, "rho": self.rho,
            "asof": self.asof, "source": self.source,
        }


@dataclass
class BtcSurface:
    slices: list[tuple[int, svimod.Svi]] = field(default_factory=list)  # (expiry unix, slice), sorted
    asof: float = 0.0
    floor: float = 0.20
    source: str = "deribit"
    # per expiry: fit error against the Deribit marks it was fitted on (vol points)
    fit: dict[int, dict] = field(default_factory=dict)

    def _w(self, k: float, expiry: int, now: float) -> float:
        T = max((expiry - now) / YEAR_SECS, 1e-6)
        sl = self.slices
        if not sl:
            raise RuntimeError("no BTC SVI slices")
        if expiry <= sl[0][0]:
            return sl[0][1].vol(k) ** 2 * T
        if expiry >= sl[-1][0]:
            return sl[-1][1].vol(k) ** 2 * T
        for (e1, s1), (e2, s2) in zip(sl, sl[1:]):
            if e1 <= expiry <= e2:
                t1, t2 = (e1 - now) / YEAR_SECS, (e2 - now) / YEAR_SECS
                w1, w2 = s1.vol(k) ** 2 * t1, s2.vol(k) ** 2 * t2
                x = (T - t1) / (t2 - t1) if t2 > t1 else 0.0
                return w1 + x * (w2 - w1)
        raise AssertionError("unreachable")

    def vol_at(self, K: float, F: float, expiry: int, now: float) -> float:
        T = max((expiry - now) / YEAR_SECS, 1e-6)
        return max(math.sqrt(max(self._w(math.log(K / F), expiry, now), 1e-12) / T), self.floor)

    def describe(self) -> dict:
        return {
            "model": "svi-per-expiry (deribit)",
            "slices": [{"expiry": e, "a": s.a, "b": s.b, "rho": s.rho, "m": s.m, "s": s.s, "atm_vol": s.vol(0.0), **({"fit": self.fit[e]} if e in self.fit else {})} for e, s in self.slices],
            "asof": self.asof, "source": self.source,
        }
