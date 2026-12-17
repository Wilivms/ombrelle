"""GARCH(1,1) on daily log returns, fitted by Gaussian maximum likelihood with
variance targeting (omega = V_L * (1 - alpha - beta), V_L = sample variance).

There are no listed XLM options to calibrate on, so the XLM ATM vol is the
GARCH forecast of the average variance over the option's life, plus a vol risk
premium (see vol.py).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.optimize import minimize

DAYS_PER_YEAR = 365.0


@dataclass(frozen=True)
class Garch:
    omega: float
    alpha: float
    beta: float
    long_run_var: float  # daily
    next_var: float  # daily variance forecast for the next day
    n_obs: int

    @property
    def persistence(self) -> float:
        return self.alpha + self.beta

    def avg_var(self, days: float) -> float:
        """Average daily variance over the next `days` days (>= 1 day)."""
        h = max(days, 1.0)
        phi = self.persistence
        if phi >= 1.0 - 1e-9:
            return self.next_var
        # sum_{k=1..h} [V_L + phi^(k-1) (next - V_L)] / h, continuous in h
        return self.long_run_var + (self.next_var - self.long_run_var) * (1.0 - phi**h) / ((1.0 - phi) * h)

    def vol(self, days: float) -> float:
        """Annualised vol for a horizon of `days` days."""
        return math.sqrt(self.avg_var(days) * DAYS_PER_YEAR)


def _filter(r: np.ndarray, omega: float, alpha: float, beta: float, v0: float) -> np.ndarray:
    v = np.empty(len(r) + 1)
    v[0] = v0
    for t in range(len(r)):
        v[t + 1] = omega + alpha * r[t] * r[t] + beta * v[t]
    return v


def _nll(params: np.ndarray, r: np.ndarray, vl: float) -> float:
    alpha, beta = params
    if alpha < 0 or beta < 0 or alpha + beta >= 0.999:
        return 1e10
    omega = vl * (1.0 - alpha - beta)
    v = _filter(r, omega, alpha, beta, vl)[:-1]
    return 0.5 * float(np.sum(np.log(v) + r * r / v))


def fit(returns: np.ndarray | list[float]) -> Garch:
    r = np.asarray(returns, dtype=float)
    if len(r) < 60:
        raise ValueError("need at least 60 daily returns")
    r = r - r.mean()
    vl = float(np.var(r))
    best = None
    for a0, b0 in ((0.05, 0.90), (0.10, 0.85), (0.15, 0.80), (0.03, 0.95)):
        res = minimize(_nll, x0=np.array([a0, b0]), args=(r, vl), method="Nelder-Mead", options={"xatol": 1e-6, "fatol": 1e-8, "maxiter": 2000})
        if best is None or res.fun < best.fun:
            best = res
    alpha, beta = (float(x) for x in best.x)
    omega = vl * (1.0 - alpha - beta)
    v = _filter(r, omega, alpha, beta, vl)
    return Garch(omega=omega, alpha=alpha, beta=beta, long_run_var=vl, next_var=float(v[-1]), n_obs=len(r))


def log_returns(closes: list[float]) -> np.ndarray:
    c = np.asarray(closes, dtype=float)
    return np.diff(np.log(c))
