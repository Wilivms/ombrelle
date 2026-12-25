"""Mistral's XLM model (empirical.py) on the real price history: the same checks as the reference model (put-call parity,
no-arbitrage bounds in strike and in time, Greeks), plus what the method itself promises."""
import json
import math
from pathlib import Path

import numpy as np
import pytest
from hypothesis import given, settings, strategies as st

from ombrelle_quoter.black76 import YEAR_SECS, black76
from ombrelle_quoter.empirical import NODES, EmpiricalSurface
from ombrelle_quoter.engine import Book, Engine, Series, scaled_params, validate

ROOT = Path(__file__).parents[2]
CLOSES = [r[2] for r in json.loads((ROOT / "docs/data/replay-prices.json").read_text())["rows"] if r[2]]
S = EmpiricalSurface(CLOSES)
MISTRAL = next(m for m in json.loads((ROOT / "deployments/makers.json").read_text())["makers"] if m["id"] == "mistral")["strategy"]
DAY, NOW, F = 86_400, 1_798_027_200, 0.1141
TENORS = [0.1, 0.5, 1, 1.5, 2, 4, 6, 7, 9, 13, 20, 29, 30, 44, 65, 70, 80]
KS = np.linspace(0.6, 1.5, 46)
engine = Engine(lambda _a, K, f, e, now: S.vol(K, f, (e - now) / YEAR_SECS), scaled_params(MISTRAL["spread_mult"], MISTRAL["cap_mult"]))


def leg(kind, K, days):
    return engine.leg_greeks(Series(1, "XLM", kind, K, int(NOW + days * DAY)), F, NOW)[0]


def test_mistral_uses_it():
    assert MISTRAL["xlm_model"] == "empirical"


@pytest.mark.parametrize("days", TENORS)
def test_parity_bounds_greeks_and_convexity(days):
    puts, calls = [leg("put", F * k, days) for k in KS], [leg("call", F * k, days) for k in KS]
    for k, p, c in zip(KS, puts, calls):
        K = F * k
        assert math.isclose(c.price - p.price, F - K, rel_tol=1e-9, abs_tol=1e-9 * F)
        assert max(K - F, 0) - 1e-9 * F <= p.price <= K and max(F - K, 0) - 1e-9 * F <= c.price <= F
        assert -1 <= p.delta <= 0 <= c.delta <= 1 and p.gamma >= 0 and p.vega >= 0
    for i in range(1, len(KS) - 1):
        assert puts[i].price >= puts[i - 1].price - 1e-9 * F and calls[i].price <= calls[i - 1].price + 1e-9 * F
        assert puts[i - 1].price - 2 * puts[i].price + puts[i + 1].price >= -1e-9 * F, "butterfly"


def test_a_longer_option_is_never_cheaper():
    for k in KS:
        prices = [leg("put", F * k, d).price for d in TENORS]
        assert all(b >= a - 1e-9 * F for a, b in zip(prices, prices[1:])), k


def test_the_average_outcome_is_todays_price():
    for _, r, w in S._nodes:
        x = np.exp(r)
        x /= w @ x
        assert math.isclose(w @ x, 1.0, rel_tol=1e-12) and math.isclose(w.sum(), 1.0, rel_tol=1e-12)


def test_it_is_the_average_payoff_over_real_returns():
    # one tenor worked out by hand, without the module's arrays
    n = NODES[0]
    r = [1.1 * math.log(b / a) for a, b in zip(CLOSES, CLOSES[n:])]
    w = [0.5 ** ((len(r) - 1 - i) / 365) for i in range(len(r))]
    mean = sum(wi * math.exp(ri) for wi, ri in zip(w, r)) / sum(w)
    want = sum(wi * max(1.0 - math.exp(ri) / mean, 0) for wi, ri in zip(w, r)) / sum(w)
    assert math.isclose(S.put(1.0, n), want, rel_tol=1e-9)
    assert math.isclose(black76(1, 1, n / 365, S.vol(1, 1, n / 365), False).price, want, rel_tol=1e-6)


def test_quotes_keep_a_spread_and_stay_under_the_maximum_payout():
    for days in (1, 7, 30, 65):
        for k in (0.7, 0.9, 1.0, 1.1, 1.3):
            p = engine.price(validate("Put", [Series(1, "XLM", "put", F * k, NOW + days * DAY)]), F, NOW, Book())
            assert p.mid < p.ask <= F * k and (p.bid is None or 0 < p.bid < p.mid)


@settings(max_examples=60, deadline=None)
@given(st.lists(st.floats(-0.4, 0.4), min_size=300, max_size=500), st.floats(0.6, 1.5), st.floats(0.05, 90))
def test_no_arbitrage_on_any_history(returns, k, days):
    s = EmpiricalSurface(list(np.exp(np.cumsum(returns))))
    h = 0.02
    a, b, c = s.put(k - h, days), s.put(k, days), s.put(k + h, days)
    assert max(k - 1, 0) - 1e-9 <= b <= k
    assert a <= b + 1e-12 and a - 2 * b + c >= -1e-12
    assert s.put(k, days * 1.3) >= b - 1e-12


def test_a_short_history_is_refused():
    with pytest.raises(ValueError):
        EmpiricalSurface(CLOSES[:200])


def test_running_sums_give_the_plain_average():
    """The fast put is the same number as averaging the payoff over every past return."""
    s = S
    for i, days in ((0, 1), (4, 7), (len(NODES) - 1, NODES[-1])):
        _, r, w = s._nodes[i]
        for scale in (1.0, 0.3):
            x = np.exp(r * scale)
            for k in (0.5, 0.9, 1.0, 1.1, 2.0):
                assert abs(s._put(i, k, scale) - float(w @ np.maximum(k - x / (w @ x), 0.0))) < 1e-12, (days, scale, k)


def test_a_whole_surface_reads_each_volatility_once():
    """Pricing an option marks the maker's whole book. Without memory, 200 options took 19 s on the server (25 Dec 2026)."""
    s = EmpiricalSurface(CLOSES)
    for _ in range(200):  # one option after the other, the same 17 positions each time
        for j in range(17):
            s.vol(0.08 + 0.005 * j, 0.12, 5 / 365)
    assert s.vol.cache_info().misses == 17
