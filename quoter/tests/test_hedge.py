from stellar_sdk import Keypair

from ombrelle_quoter import chain
from ombrelle_quoter.hedge import HedgeConfig, HedgePosition, Hedger, HedgeVenue, NoetherVenue, VenueStatus


class FakeVenue(HedgeVenue):
    def __init__(self, name="fake", available=True, fee=10.0, px=0.113):
        self.name, self.available, self.fee, self.px = name, available, fee, px
        self.pos: list[HedgePosition] = []
        self.opened, self.closed = [], []
        self._id = 0

    def status(self, asset):
        return VenueStatus(self.available, "" if self.available else "down", 1000.0, self.fee)

    def price(self, asset):
        return self.px

    def positions(self, asset):
        return [p for p in self.pos if p.asset == asset]

    def open(self, asset, delta, price):
        # Noether is one-way per asset: opening against an open position fails with NetsToZero (#91)
        if any(p.asset == asset and p.delta * delta < 0 for p in self.pos):
            raise RuntimeError("HostError: Error(Contract, #91)")
        self._id += 1
        p = HedgePosition(self.name, self._id, asset, delta, abs(delta) * price, abs(delta) * price / 2, price)
        self.pos.append(p)
        self.opened.append(delta)
        return p, f"tx{self._id}"

    def close(self, pos, price):
        self.pos = [p for p in self.pos if p.id != pos.id]
        self.closed.append(pos.id)
        return f"close{pos.id}"


CFG = HedgeConfig(max_hedge={"XLM": 20_000.0, "BTC": 0.05}, min_trade_usd=20.0)


def test_hedges_against_book_delta():
    v = FakeVenue()
    rec = Hedger([v], CFG).rebalance("XLM", 5_000.0)
    assert rec["degraded"] is False and v.opened == [-5_000.0]


def test_hedge_is_capped():
    v = FakeVenue()
    Hedger([v], CFG).rebalance("XLM", 100_000.0)
    assert v.opened == [-20_000.0]


def test_small_moves_stay_within_band():
    v = FakeVenue()
    h = Hedger([v], CFG)
    h.rebalance("XLM", 5_000.0)
    rec = h.rebalance("XLM", 5_100.0)
    assert rec["reason"] == "within band" and v.opened == [-5_000.0]


def test_flip_closes_then_opens():
    v = FakeVenue()
    h = Hedger([v], CFG)
    h.rebalance("XLM", 5_000.0)  # short 5000
    h.rebalance("XLM", -3_000.0)  # now needs long 3000: close the short, open long
    assert v.closed == [1] and v.opened[-1] == 3_000.0
    assert sum(p.delta for p in v.pos) == 3_000.0


def test_picks_cheapest_available_and_degrades_when_none():
    a, b, c = FakeVenue("a", fee=20), FakeVenue("b", fee=5), FakeVenue("c", available=False, fee=1)
    Hedger([a, b, c], CFG).rebalance("XLM", 5_000.0)
    assert b.opened and not a.opened and not c.opened
    rec = Hedger([FakeVenue(available=False)], CFG).rebalance("XLM", 5_000.0)
    assert rec["degraded"] is True


def test_shrinking_a_hedge_never_opens_against_an_open_position():
    # short 5000, book delta falls to 2000: the short is larger than the trade,
    # so it is closed and a smaller short reopened (Noether has no partial close)
    v = FakeVenue()
    h = Hedger([v], CFG)
    h.rebalance("XLM", 5_000.0)
    rec = h.rebalance("XLM", 2_000.0)
    assert rec["reason"] == "rebalanced"
    assert v.closed == [1] and v.opened[-1] == -2_000.0
    assert sum(p.delta for p in v.pos) == -2_000.0


def test_mixed_sides_are_unwound_before_opening():
    v = FakeVenue()
    v.pos = [HedgePosition("fake", 7, "XLM", 3_000.0, 339.0, 169.5, 0.113), HedgePosition("fake", 8, "XLM", -10_000.0, 1130.0, 565.0, 0.113)]
    v._id = 8
    Hedger([v], CFG).rebalance("XLM", 5_000.0)  # current -7000, target -5000
    assert all(p.delta < 0 for p in v.pos)
    assert sum(p.delta for p in v.pos) == -5_000.0


def test_noether_claims_from_the_faucet_only_when_low_and_not_twice_in_a_row(monkeypatch):
    free, asked = [812.0], []
    v = NoetherVenue.__new__(NoetherVenue)
    v.kp, v.usdc, v._claimed = Keypair.random(), "C", 0.0

    class Http:
        def post(self, url, json, timeout):
            asked.append(json)
            return type("R", (), {"json": lambda _: {"success": True, "txHash": "ab"}})()

    v.http = Http()
    monkeypatch.setattr(chain, "read", lambda *a: int(free[0] * 1e7))
    assert v.refill() is None and not asked
    free[0] = 120.0
    assert "ab" in v.refill() and asked == [{"address": v.kp.public_key, "amount": 1000}]
    assert v.refill() is None and len(asked) == 1  # the payment may still be on its way
