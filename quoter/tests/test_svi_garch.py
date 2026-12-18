import math

import numpy as np
from hypothesis import given, settings, strategies as st

from ombrelle_quoter import garch, svi
from ombrelle_quoter.black76 import black76

KS = np.linspace(-1.0, 1.0, 201)


@given(st.floats(0.2, 2.0), st.floats(1 / 365 / 4, 0.25))
def test_parametric_smile_is_arbitrage_free(atm, T):
    s = svi.parametric(atm, T)
    assert s.is_valid()
    assert math.isclose(s.w(0.0), atm * atm * T, rel_tol=1e-12)
    assert min(s.g(float(k)) for k in KS) >= -1e-9  # Durrleman: no butterfly arbitrage


@settings(max_examples=50)
@given(st.floats(0.3, 1.5), st.floats(1 / 365, 30 / 365))
def test_smile_call_prices_convex_in_strike(atm, T):
    s = svi.parametric(atm, T)
    F = 0.113
    ks = np.linspace(0.8, 1.2, 81) * F
    c = [black76(F, k, T, s.vol(math.log(k / F)), True).price for k in ks]
    d2 = np.diff(c, 2)
    assert (np.diff(c) <= 1e-12).all()
    assert (d2 >= -1e-10).all()


def test_svi_fit_recovers_a_known_slice():
    true = svi.Svi(a=0.002, b=0.05, rho=-0.3, m=0.01, s=0.08, T=7 / 365)
    k = np.linspace(-0.3, 0.3, 25)
    iv = np.array([true.vol(float(x)) for x in k])
    fit = svi.fit(k, iv, true.T)
    assert fit.is_valid()
    assert max(abs(fit.vol(float(x)) - true.vol(float(x))) for x in k) < 2e-3


def test_fit_error_reports_vol_points_against_the_marks():
    from ombrelle_quoter.marketdata import fit_error
    true = svi.Svi(a=0.002, b=0.05, rho=-0.3, m=0.01, s=0.08, T=7 / 365)
    k = [float(x) for x in np.linspace(-0.3, 0.3, 11)]
    marks = [true.vol(x) for x in k]
    e = fit_error(true, k, marks)
    assert e["n"] == 11 and e["rmse_vol"] < 1e-12 and e["k_range"] == [-0.3, 0.3]
    bumped = marks[:5] + [marks[5] + 0.02] + marks[6:]  # one mark 2 vol pts off
    e2 = fit_error(true, k, bumped)
    assert abs(e2["max_abs_vol"] - 0.02) < 1e-12
    assert abs(e2["rmse_vol"] - 0.02 / math.sqrt(11)) < 1e-12


def _simulate(omega, alpha, beta, n, seed=7):
    rng = np.random.default_rng(seed)
    v = omega / (1 - alpha - beta)
    r = np.empty(n)
    for t in range(n):
        r[t] = math.sqrt(v) * rng.standard_normal()
        v = omega + alpha * r[t] ** 2 + beta * v
    return r


def test_garch_fit_recovers_parameters():
    r = _simulate(2e-5, 0.10, 0.85, 4000)
    g = garch.fit(r)
    assert abs(g.alpha - 0.10) < 0.04 and abs(g.beta - 0.85) < 0.06
    assert g.persistence < 1


def test_garch_term_structure():
    g = garch.fit(_simulate(2e-5, 0.10, 0.85, 1500))
    assert math.isclose(g.vol(1), math.sqrt(g.next_var * 365), rel_tol=1e-12)
    # long horizons converge to the long-run vol
    assert abs(g.vol(5000) - math.sqrt(g.long_run_var * 365)) < 0.02 * math.sqrt(g.long_run_var * 365)
    # monotone in horizon between next-day and long-run
    vols = [g.vol(d) for d in (1, 2, 5, 10, 30, 90)]
    assert vols == sorted(vols) or vols == sorted(vols, reverse=True)
