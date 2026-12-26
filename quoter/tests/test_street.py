"""Nobody can buy from one of our makers and sell to another at a profit at the same moment (DECISIONS E29)."""
import itertools
import json
import math

import pytest

from ombrelle_quoter import chain, garch
from ombrelle_quoter.black76 import YEAR_SECS
from ombrelle_quoter.empirical import EmpiricalSurface
from ombrelle_quoter.engine import Book, Engine, Instrument, QuoteRejected, scaled_params, validate
from ombrelle_quoter.vol import XlmSurface
from helpers import grid

NOW = 1_798_250_000.0
SPOT = 0.113


@pytest.fixture(scope="module")
def models():
    rows = json.loads((chain.ROOT / "docs/data/replay-prices.json").read_text())["rows"]
    closes = [float(r[2]) for r in rows if r[2]]
    past, model = EmpiricalSurface(closes), XlmSurface(garch=garch.fit(garch.log_returns(closes[-720:])), rv_24h=0.8, asof=NOW, source="test")
    fn = lambda surf: lambda asset, K, F, expiry, now: surf.vol(K, F, max((expiry - now) / YEAR_SECS, 1e-6))  # noqa: E731
    return {"garch": fn(model), "empirical": fn(past)}


def makers(models, street=True):
    """The three makers of deployments/makers.json, as they are configured."""
    out = {}
    for m in json.loads((chain.ROOT / "deployments/makers.json").read_text())["makers"]:
        if m.get("enabled", True):
            s = m["strategy"]
            mine = s.get("xlm_model", "garch")
            other = [models["garch" if mine == "empirical" else "empirical"]]
            out[m["id"]] = Engine(models[mine], scaled_params(s["spread_mult"], s["cap_mult"]), street=(lambda a, o=other: o) if street else None)
    return out


def instruments(series):
    for e in sorted({s.expiry for s in series}):
        for kind, one, two in (("put", "Put", "PutSpread"), ("call", "CoveredCall", "CallSpread")):
            legs = sorted((s for s in series if s.expiry == e and s.kind == kind), key=lambda s: s.strike)
            yield from (validate(one, [s]) for s in legs)
            yield from (validate(two, [a, b]) for a, b in itertools.combinations(legs, 2))


def crossed(engines, books):
    out = []
    long = [s for d in (0, 14, 40) for s in grid(NOW + d * 86400, SPOT)]
    for inst in instruments(long):
        p = {k: e.price(inst, SPOT, NOW, books.get(k, Book())) for k, e in engines.items()}
        out += [(inst, a, b) for a, b in itertools.permutations(p, 2) if p[a].bid is not None and p[a].bid > p[b].ask]
    return out


def test_makers_would_cross_without_the_ceiling(models):
    assert crossed(makers(models, street=False), {})  # the defect: this is what the test below prevents


def test_no_maker_bids_above_another_makers_ask(models):
    engines = makers(models)
    assert crossed(engines, {}) == []
    # nor when their inventories push them in opposite directions as far as the skew goes
    for sign in (1, -1):
        books = {k: Book(hedge_delta={"XLM": sign * (-1) ** i * 1e9}) for i, k in enumerate(engines)}
        assert crossed(engines, books) == []


def test_asks_are_untouched_and_most_bids_remain(models):
    with_, without = makers(models), makers(models, street=False)
    kept = total = 0
    for inst in instruments(grid(NOW, SPOT)):
        for k in with_:
            a, b = with_[k].price(inst, SPOT, NOW, Book()), without[k].price(inst, SPOT, NOW, Book())
            assert a.ask == b.ask and a.mid == b.mid
            assert a.bid is None or a.bid <= b.bid
            total += b.bid is not None
            kept += a.bid is not None
    assert kept > 0.9 * total


def test_no_bid_while_the_other_model_is_missing(models):
    def missing(*_):
        raise QuoteRejected("model_unavailable")

    s = next(s for s in grid(NOW, SPOT) if s.kind == "put")
    p = Engine(models["garch"], street=lambda a: [missing]).price(validate("Put", [s]), SPOT, NOW, Book())
    assert p.bid is None and p.ask > 0  # still sells
    assert math.isinf(Engine(models["garch"]).street_low(Instrument("Put", (s,)), SPOT, NOW))
