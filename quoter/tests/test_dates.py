"""Date test: run under faketime for every day to 2027-01-29 (scripts/date-test.sh).
Uses the real clock (chain.now) so the shifted date is exercised end to end."""
from ombrelle_quoter import chain
from ombrelle_quoter.engine import validate
from helpers import book, engine, grid, listable_expiries


def test_grid_prices_on_the_current_date():
    now = chain.now()
    exps = listable_expiries(now)
    assert len(exps) == 5 and all(e - now >= 3600 for e in exps)
    assert all(e % 86400 == 8 * 3600 for e in exps) and exps == sorted(exps)
    e, b = engine(), book()
    for s in grid(now):
        inst = validate("Put" if s.kind == "put" else "CoveredCall", [s])
        p = e.price(inst, 0.113, now, b)
        assert p.ask > 0 and p.ask >= p.mid and (p.bid is None or p.bid < p.ask)
        assert 0 < p.T <= 6 / 365 + 1e-9


def test_expired_series_drop_out_of_the_book_delta():
    now = chain.now()
    e = engine()
    s = grid(now)[0]
    b = book(net={s.id: -1000.0}, series={s.id: s})
    assert e.book_delta(b, "XLM", 0.113, now) != 0
    assert e.book_delta(b, "XLM", 0.113, s.expiry + 1) == 0
