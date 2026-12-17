"""Shared fixtures: a flat-ish vol function and a daily 08:00 UTC grid
(mirror of shared/src/grid.ts listableExpiries)."""
import math

from ombrelle_quoter import svi
from ombrelle_quoter.black76 import YEAR_SECS
from ombrelle_quoter.engine import Book, Engine, Series

DAY = 86400
EXPIRY_TOD = 8 * 3600


def vol_fn(asset, K, F, expiry, now):
    T = max((expiry - now) / YEAR_SECS, 1e-6)
    return svi.parametric(0.8 if asset == "XLM" else 0.6, T).vol(math.log(K / F))


def listable_expiries(now, n=5, min_tte=3600):
    first = (int(now) // DAY) * DAY + EXPIRY_TOD
    out, e = [], first
    while len(out) < n:
        if e - now >= min_tte:
            out.append(e)
        e += DAY
    return out


def grid(now, spot=0.113, asset="XLM", step=0.005):
    out, sid = [], 1
    for e in listable_expiries(now):
        for i in range(-3, 4):
            k = round(spot / step) * step + i * step
            for kind in ("call", "put"):
                out.append(Series(sid, asset, kind, round(k, 7), e))
                sid += 1
    return out


def engine():
    return Engine(vol_fn)


def book(**kw):
    b = Book(vault={"USDC": 10_000.0, "XLM": 1_000.0})
    for k, v in kw.items():
        setattr(b, k, v)
    return b
