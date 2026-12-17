"""Property tests: put-call parity, no-arbitrage bounds, strike monotonicity and
convexity, Greeks signs and consistency."""
import math

from hypothesis import given, settings, strategies as st

from ombrelle_quoter.black76 import black76, implied_vol

F = st.floats(0.01, 100_000)
M = st.floats(0.5, 2.0)  # K / F
T = st.floats(1 / 365 / 24, 1.0)
V = st.floats(0.05, 3.0)


@given(F, M, T, V)
def test_put_call_parity(f, m, t, v):
    k = f * m
    c, p = black76(f, k, t, v, True).price, black76(f, k, t, v, False).price
    assert math.isclose(c - p, f - k, rel_tol=1e-9, abs_tol=1e-9 * f)


@given(F, M, T, V)
def test_bounds(f, m, t, v):
    k = f * m
    c, p = black76(f, k, t, v, True).price, black76(f, k, t, v, False).price
    tol = 1e-9 * f
    assert max(f - k, 0) - tol <= c <= f + tol
    assert max(k - f, 0) - tol <= p <= k + tol


@given(F, M, T, V, st.floats(1e-3, 0.2))
def test_strike_monotone_and_convex(f, m, t, v, h):
    k = f * m
    dk = k * h
    c = [black76(f, k + i * dk, t, v, True).price for i in (-1, 0, 1)]
    p = [black76(f, k + i * dk, t, v, False).price for i in (-1, 0, 1)]
    tol = 1e-9 * f
    assert c[0] + tol >= c[1] >= c[2] - tol  # calls decrease in K
    assert p[0] - tol <= p[1] <= p[2] + tol  # puts increase in K
    assert c[0] - 2 * c[1] + c[2] >= -tol  # convex
    assert p[0] - 2 * p[1] + p[2] >= -tol


@given(F, M, T, V)
def test_greeks_signs(f, m, t, v):
    k = f * m
    c, p = black76(f, k, t, v, True), black76(f, k, t, v, False)
    assert 0 <= c.delta <= 1 and -1 <= p.delta <= 0
    assert math.isclose(c.delta - p.delta, 1.0, abs_tol=1e-12)
    assert c.gamma >= 0 and math.isclose(c.gamma, p.gamma, rel_tol=1e-12, abs_tol=1e-300)
    assert c.vega >= 0 and c.theta <= 0


@settings(max_examples=200)
@given(st.floats(0.05, 50_000), st.floats(0.7, 1.4), st.floats(2 / 365, 0.5), st.floats(0.1, 2.0))
def test_delta_matches_finite_difference(f, m, t, v):
    k, h = f * m, f * 1e-5
    g = black76(f, k, t, v, True)
    fd = (black76(f + h, k, t, v, True).price - black76(f - h, k, t, v, True).price) / (2 * h)
    assert abs(g.delta - fd) < 1e-4


@settings(max_examples=200)
@given(st.floats(0.05, 50_000), st.floats(0.8, 1.25), st.floats(2 / 365, 0.5), st.floats(0.1, 2.0))
def test_implied_vol_roundtrip(f, m, t, v):
    k = f * m
    g = black76(f, k, t, v, False)
    price = g.price
    if g.vega < 1e-3 * f:
        return  # vega ~ 0: implied vol is ill-posed there (any vol gives ~ the same price)
    assert abs(implied_vol(price, f, k, t, False) - v) < 1e-4


def test_expiry_is_intrinsic():
    assert math.isclose(black76(0.12, 0.11, 0.0, 0.8, True).price, 0.01)
    assert black76(0.10, 0.11, 0.0, 0.8, False).delta == -1.0
