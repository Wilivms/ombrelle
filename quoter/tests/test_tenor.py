"""Pricing at 30 and 65 days, for every maker that uses the model (Reference, Mistral, Sirocco: the same surfaces,
their spread and cap multipliers from deployments/makers.json), since the grid now lists month-end expiries two months
out (DECISIONS E19): put-call parity, no-arbitrage bounds in strike and in time, Greeks, and spreads that stay sensible.
maker-min (fixed 80 % vol Black-Scholes) is checked live, its prices are in docs/STATUS.md."""
import json
import math
from pathlib import Path

import numpy as np
import pytest

from ombrelle_quoter import svi
from ombrelle_quoter.black76 import YEAR_SECS
from ombrelle_quoter.engine import Book, Engine, Series, scaled_params, validate
from ombrelle_quoter.garch import Garch
from ombrelle_quoter.vol import BtcSurface, XlmSurface

DAY = 86400
NOW = 1_798_027_200  # 2026-12-23 12:00 UTC
TENORS = (30, 65)
MAKERS = {m["id"]: m["strategy"] for m in json.loads((Path(__file__).parents[2] / "deployments" / "makers.json").read_text())["makers"] if "spread_mult" in m["strategy"]}


def xlm_surface(rv=None, today=1.10):
    # daily variance: long run 70 % a year, today 110 % by default (a volatile day): GARCH mean-reverts over weeks
    vl, vn = 0.70**2 / 365, today**2 / 365
    return XlmSurface(garch=Garch(omega=vl * 0.05, alpha=0.08, beta=0.87, long_run_var=vl, next_var=vn, n_obs=1000), rv_24h=rv)


def btc_surface():
    # two Deribit-like slices around the tenors, then the last one carried forward
    return BtcSurface(slices=[(NOW + 28 * DAY, svi.parametric(0.48, 28 / 365, 0.3, -0.2)), (NOW + 91 * DAY, svi.parametric(0.52, 91 / 365, 0.3, -0.2))])


def engines():
    x, b = xlm_surface(rv=1.5), btc_surface()

    def vol(asset, K, F, expiry, now):
        return x.vol(K, F, max((expiry - now) / YEAR_SECS, 1e-6)) if asset == "XLM" else b.vol_at(K, F, expiry, now)

    return {mid: Engine(vol, scaled_params(st.get("spread_mult"), st.get("cap_mult"))) for mid, st in MAKERS.items()}


SPOT = {"XLM": 0.1141, "BTC": 88_000.0}


def expiry(days):
    return NOW + days * DAY


def strikes(asset):
    return [SPOT[asset] * m for m in np.linspace(0.7, 1.3, 13)]


def book():
    return Book(vault={"USDC": 1e9, "XLM": 1e9})


def test_makers_under_test():
    assert set(MAKERS) == {"reference", "mistral", "sirocco"}


@pytest.mark.parametrize("asset", ["XLM", "BTC"])
@pytest.mark.parametrize("days", TENORS)
def test_parity_bounds_and_greeks(asset, days):
    e = engines()["reference"]
    F, T = SPOT[asset], days / 365
    puts, calls = [], []
    for K in strikes(asset):
        p, _ = e.leg_greeks(Series(1, asset, "put", K, expiry(days)), F, NOW)
        c, _ = e.leg_greeks(Series(2, asset, "call", K, expiry(days)), F, NOW)
        assert math.isclose(c.price - p.price, F - K, rel_tol=1e-9, abs_tol=1e-9 * F), "put-call parity (undiscounted forward)"
        assert max(K - F, 0) - 1e-12 <= p.price <= K, "put between intrinsic and strike"
        assert max(F - K, 0) - 1e-12 <= c.price <= F, "call between intrinsic and spot"
        assert -1 <= p.delta <= 0 and 0 <= c.delta <= 1
        assert p.gamma > 0 and p.vega > 0 and math.isclose(p.gamma, c.gamma, rel_tol=1e-9)
        puts.append(p.price)
        calls.append(c.price)
    Ks = strikes(asset)
    for i in range(1, len(Ks) - 1):
        # monotone and convex in strike (butterflies are worth >= 0)
        assert puts[i] >= puts[i - 1] and calls[i] <= calls[i - 1]
        assert puts[i - 1] - 2 * puts[i] + puts[i + 1] >= -1e-12 * F


@pytest.mark.parametrize("asset", ["XLM", "BTC"])
def test_term_structure_has_no_calendar_arbitrage(asset):
    e = engines()["reference"]
    F = SPOT[asset]
    for K in strikes(asset):
        last_w, last_p = 0.0, 0.0
        for days in (1, 2, 3, 3.5, 4, 5, 7, 14, 21, 30, 45, 65):
            t = NOW + int(days * DAY)
            g, v = e.leg_greeks(Series(1, asset, "put", K, t), F, NOW)
            w = v * v * days / 365
            assert w >= last_w - 1e-12, f"{asset} K={K:.4f}: total variance falls at {days} d"
            assert g.price >= last_p - 1e-12, f"{asset} K={K:.4f}: a longer put is cheaper at {days} d"
            last_w, last_p = w, g.price
    # ATM vega grows with tenor
    v30 = e.leg_greeks(Series(1, asset, "put", F, expiry(30)), F, NOW)[0].vega
    v65 = e.leg_greeks(Series(1, asset, "put", F, expiry(65)), F, NOW)[0].vega
    assert v65 > v30 > 0


def test_xlm_realised_vol_floor_no_longer_steps_down_at_day_3():
    """The bug this fixed: with a volatile day, 0.9 x rv floored tenors <= 3 days and stopped at once."""
    x = xlm_surface(rv=2.5)
    w = [x.atm_vol(d / 365) ** 2 * d / 365 for d in (2.9, 3.0, 3.01, 3.5, 4, 10)]
    assert all(b >= a - 1e-15 for a, b in zip(w, w[1:])), w


@pytest.mark.parametrize("maker", ["reference", "mistral", "sirocco"])
@pytest.mark.parametrize("asset", ["XLM", "BTC"])
@pytest.mark.parametrize("days", TENORS)
def test_spreads_stay_sensible(maker, asset, days):
    e = engines()[maker]
    mult = MAKERS[maker]["spread_mult"][asset]
    F = SPOT[asset]
    for m in (0.8, 0.9, 1.0, 1.1):
        s = Series(1, asset, "put", F * m, expiry(days))
        p = e.price(validate("Put", [s]), F, NOW, book())
        assert p.bid is not None and 0 <= p.bid < p.mid < p.ask <= s.strike, "bid < mid < ask <= max payoff"
        rel = (p.ask - p.bid) / p.mid
        # half-spread floor is 5 % of mid times the maker's multiplier; vega term at most 3 vol points times it
        assert rel >= 2 * 0.05 * mult - 1e-9
        vol_pts = (p.ask - p.bid) / p.greeks.vega
        assert vol_pts <= max(2 * 0.03 * mult, 2 * 0.05 * mult * p.mid / p.greeks.vega) + 1e-9
        # near the money, at one or two months, a round trip costs at most 25 % of the premium for the tightest
        # makers, 45 % for Sirocco's 2x XLM spread (further out the 3-vol-point term dominates a small premium)
        if m >= 0.9:
            assert rel <= (0.45 if mult > 1 else 0.25), f"{maker} {asset} {days}d {m:.0%}: spread {rel:.1%} of mid"


@pytest.mark.parametrize("days", TENORS)
def test_xlm_ninety_percent_put_costs_a_sensible_share_of_spot(days):
    """What the protection agent buys: a 90 % put. On a calm day (70 % vol), a few % of the protected value."""
    x = xlm_surface(today=0.70)
    e = Engine(lambda a, K, F, t, now: x.vol(K, F, (t - now) / YEAR_SECS))
    F = SPOT["XLM"]
    p = e.price(validate("Put", [Series(1, "XLM", "put", round(F * 0.9, 3), expiry(days))]), F, NOW, book())
    share = p.ask / F
    assert (0.01 if days == 30 else 0.025) < share < (0.06 if days == 30 else 0.10), f"{days} d: {share:.1%} of spot"
