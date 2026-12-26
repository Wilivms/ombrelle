import math

import pytest

from ombrelle_quoter.engine import DEGRADED_SPREAD_MULT, QuoteRejected, Series, to_stroops, validate
from helpers import book, engine

NOW = 1_797_480_000.0
EXP = 1_797_580_800  # 2026-12-18 08:00 UTC
S = 0.113


def put(sid=1, k=0.11, exp=EXP, test=False):
    return Series(sid, "XLM", "put", k, exp, test)


def call(sid=2, k=0.12, exp=EXP):
    return Series(sid, "XLM", "call", k, exp)


def test_bid_mid_ask_order_and_floor():
    e, b = engine(), book()
    p = e.price(validate("Put", [put()]), S, NOW, b)
    assert p.bid is not None and p.bid < p.mid < p.ask
    assert p.half_spread >= 0.05 * p.mid  # spread floor


def test_spreads_are_bounded_by_width():
    e, b = engine(), book()
    lo, hi = call(2, 0.10), call(3, 0.125)
    p = e.price(validate("CallSpread", [lo, hi]), S, NOW, b)
    assert 0 < p.mid < 0.025 and p.ask <= 0.025 + 1e-12
    lo, hi = put(4, 0.10), put(5, 0.125)
    p = e.price(validate("PutSpread", [lo, hi]), S, NOW, b)
    assert 0 < p.mid < 0.025 and p.ask <= 0.025 + 1e-12


def test_spread_value_equals_leg_difference():
    e, b = engine(), book()
    c1, c2 = call(2, 0.11), call(3, 0.12)
    sp = e.value(validate("CallSpread", [c1, c2]), S, NOW)[0].price
    v1 = e.value(validate("CoveredCall", [c1]), S, NOW)[0].price
    v2 = e.value(validate("CoveredCall", [c2]), S, NOW)[0].price
    assert math.isclose(sp, v1 - v2, rel_tol=1e-12)


def test_inventory_skew_direction():
    """Maker short puts => long delta => puts dearer, calls cheaper."""
    e = engine()
    flat = book()
    p0 = e.price(validate("Put", [put()]), S, NOW, flat)
    long_delta = book(net={9: -200_000.0}, series={9: put(9, 0.115)})
    p1 = e.price(validate("Put", [put()]), S, NOW, long_delta)
    c0 = e.price(validate("CoveredCall", [call()]), S, NOW, flat)
    c1 = e.price(validate("CoveredCall", [call()]), S, NOW, long_delta)
    assert p1.skew > 0 and p1.ask > p0.ask
    assert c1.skew < 0 and c1.ask < c0.ask
    # a hedge that offsets the delta removes the skew
    hedged = book(net={9: -200_000.0}, series={9: put(9, 0.115)}, hedge_delta={"XLM": -e.book_delta(long_delta, "XLM", S, NOW)})
    assert abs(e.price(validate("Put", [put()]), S, NOW, hedged).skew) < 1e-12


def test_degraded_widens_spreads_and_lowers_caps():
    e = engine()
    p0 = e.price(validate("Put", [put()]), S, NOW, book())
    p1 = e.price(validate("Put", [put()]), S, NOW, book(degraded=True))
    assert math.isclose(p1.half_spread, DEGRADED_SPREAD_MULT * p0.half_spread)
    inst = validate("Put", [put()])
    e.check(inst, True, 15_000, p0, book(), NOW)  # under the 20k series cap
    with pytest.raises(QuoteRejected) as r:
        e.check(inst, True, 15_000, p1, book(degraded=True), NOW)  # over the halved cap
    assert r.value.reason == "series_cap"


def test_caps_and_collateral():
    e = engine()
    inst = validate("Put", [put()])
    p = e.price(inst, S, NOW, book())
    with pytest.raises(QuoteRejected, match="series_cap"):
        e.check(inst, True, 25_000, p, book(), NOW)
    near = book(net={1: -19_000.0}, series={1: put()})
    with pytest.raises(QuoteRejected, match="series_cap"):
        e.check(inst, True, 2_000, p, near, NOW)
    e.check(inst, False, 2_000, p, near, NOW)  # buying back reduces exposure: fine
    with pytest.raises(QuoteRejected, match="maker_collateral"):
        e.check(inst, True, 10_000, p, book(vault={"USDC": 100.0}), NOW)
    cc = validate("CoveredCall", [call()])
    with pytest.raises(QuoteRejected, match="maker_collateral"):
        e.check(cc, True, 5_000, e.price(cc, S, NOW, book()), book(), NOW)  # vault holds 1000 XLM


def test_expiry_cap():
    e = engine()
    others = {i: Series(i, "XLM", "put", 0.10 + i * 0.001, EXP) for i in range(10, 13)}
    b = book(net={10: -19_000.0, 11: -19_000.0, 12: -19_000.0}, series=others)
    inst = validate("Put", [put()])
    with pytest.raises(QuoteRejected, match="expiry_cap"):
        e.check(inst, True, 5_000, e.price(inst, S, NOW, b), b, NOW)


def test_rejects_test_series_and_late_quotes():
    e = engine()
    inst = validate("Put", [put(test=True)])
    with pytest.raises(QuoteRejected, match="test_series"):
        e.check(inst, True, 100, e.price(inst, S, NOW, book()), book(), NOW)
    inst = validate("Put", [put()])
    with pytest.raises(QuoteRejected, match="too_close_to_expiry"):
        e.check(inst, True, 100, e.price(inst, S, EXP - 300, book()), book(), EXP - 300)


def test_instrument_validation():
    with pytest.raises(QuoteRejected):
        validate("Put", [call()])
    with pytest.raises(QuoteRejected):
        validate("CoveredCall", [Series(1, "BTC", "call", 50_000, EXP)])
    with pytest.raises(QuoteRejected):
        validate("CallSpread", [call(2, 0.12), call(3, 0.11)])  # K1 must be < K2
    with pytest.raises(QuoteRejected):
        validate("PutSpread", [put(1, 0.10), put(2, 0.11, exp=EXP + 86400)])


def test_rounding_favours_the_maker():
    assert to_stroops(0.00000001, up=True) == 1
    assert to_stroops(0.00000009, up=False) == 0
    assert to_stroops(1.5, up=True) == 15_000_000 == to_stroops(1.5, up=False)


def test_scaled_params_tighten_spread_and_caps():
    from ombrelle_quoter.engine import DEFAULT_PARAMS, scaled_params
    p = scaled_params({"XLM": 0.6}, {"XLM": 0.25, "BTC": 0.5})
    x, b = p["XLM"], p["BTC"]
    assert x.vol_half_spread == DEFAULT_PARAMS["XLM"].vol_half_spread * 0.6
    assert x.min_half_spread_frac == DEFAULT_PARAMS["XLM"].min_half_spread_frac * 0.6
    assert x.series_cap == DEFAULT_PARAMS["XLM"].series_cap * 0.25
    assert b.vol_half_spread == DEFAULT_PARAMS["BTC"].vol_half_spread
    assert b.expiry_cap == DEFAULT_PARAMS["BTC"].expiry_cap * 0.5


def test_tighter_strategy_quotes_inside_the_reference():
    from helpers import grid, vol_fn
    from ombrelle_quoter import chain
    from ombrelle_quoter.engine import Book, Engine, scaled_params, validate
    now = chain.now()
    s = max((x for x in grid(now) if x.kind == "put" and abs(x.strike - 0.115) < 1e-9), key=lambda x: x.expiry)
    inst = validate("Put", [s])
    ref = Engine(vol_fn).price(inst, 0.113, now, Book())
    tight = Engine(vol_fn, scaled_params({"XLM": 0.6})).price(inst, 0.113, now, Book())
    wide = Engine(vol_fn, scaled_params({"XLM": 2.0})).price(inst, 0.113, now, Book())
    assert abs(tight.mid - ref.mid) < 1e-12
    assert ref.bid < tight.bid < tight.ask < ref.ask < wide.ask


@pytest.mark.parametrize("net", [0.0, -5_000.0, -20_000.0, 3_000.0])
@pytest.mark.parametrize("degraded", [False, True])
def test_room_is_exactly_what_check_accepts(net, degraded):
    """The size shown with an indicative price is the largest one the maker signs, and not one unit more."""
    e, s = engine(), put(1, 0.11)
    b = book(net={1: net, 7: -30_000.0}, series={1: s, 7: put(7, 0.10)}, degraded=degraded)
    inst = validate("Put", [s])
    p = e.price(inst, S, NOW, b)
    for taker_buys, room in zip((True, False), e.room(s, p, b), strict=True):
        if room > 0:
            e.check(inst, taker_buys, room - 1e-6, p, b, NOW)
        with pytest.raises(QuoteRejected):
            e.check(inst, taker_buys, room + 1, p, b, NOW)
