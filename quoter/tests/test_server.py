"""HTTP API with an offline State (no network): shapes, signing, rejections."""
import threading

import pytest
from fastapi.testclient import TestClient
from stellar_sdk import Keypair

from ombrelle_quoter import chain, server
from ombrelle_quoter.engine import Book, Engine
from ombrelle_quoter.hedge import Hedger
from ombrelle_quoter.quote import Quote, digest
from helpers import grid, vol_fn

M = "CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P"
MAKER = "GBXDBMMABVGUF6BGCDHT4XY2N4XMUURTS3DRXAWNAS4S7LFS2GIB7XGA"


class OfflineState(server.State):
    def __init__(self, now):
        self.market, self.maker, self.src = M, MAKER, MAKER
        self.signer = Keypair.random()
        self.xlm = self.btc = self.xlm_other = None
        self.series_list = grid(now)
        self.book = Book(series={s.id: s for s in self.series_list}, vault={"USDC": 10_000.0, "XLM": 1_000.0})
        self.book_at = now
        self.params = {"XLM": {"min_size": 100_000_000, "max_size_per_fill": 1_000_000_000_000}}
        self.errors, self.lock, self._nonce = {}, threading.Lock(), 0
        self.engine = Engine(vol_fn)
        self.hedger = Hedger([])
        self.spot = {"XLM": (0.113, 1e18)}
        self.listed, self.listed_at = {s.id: s for s in self.series_list}, now

    def refresh_book(self, force=False, max_age=0):
        pass


def client():
    st = OfflineState(chain.now())
    return TestClient(server.create_app(st, background=False)), st


def test_rfq_returns_a_signed_quote():
    c, st = client()
    put = next(s for s in st.series_list if s.kind == "put" and abs(s.strike - 0.11) < 1e-9)
    r = c.post("/rfq", json={"instrument": {"type": "Put", "legs": [put.id]}, "side": "buy", "size": "500"})
    assert r.status_code == 200, r.text
    j = r.json()
    q = j["quote"]
    assert q["size"] == "5000000000" and q["side"] == 0 and q["expiry"] == put.expiry and q["underlying"] == 0
    assert 0 < q["validUntil"] - chain.now() <= 31
    quote = Quote(maker=q["maker"], instrument_type="Put", legs=tuple(q["instrument"]["legs"]), side=0, size=int(q["size"]),
                  premium=int(q["premium"]), valid_until=q["validUntil"], nonce=int(q["nonce"]), taker=None, underlying=0, expiry=q["expiry"])
    assert digest(M, quote, chain.PASSPHRASE).hex() == j["digest"]
    st.signer.verify(bytes.fromhex(j["digest"]), bytes.fromhex(j["signature"]))
    assert float(j["pricing"]["bid"]) < float(j["pricing"]["mid"]) < float(j["pricing"]["ask"])


def test_nonces_are_unique():
    c, st = client()
    put = next(s for s in st.series_list if s.kind == "put")
    body = {"instrument": {"type": "Put", "legs": [put.id]}, "side": "buy", "size": "100"}
    nonces = {c.post("/rfq", json=body).json()["quote"]["nonce"] for _ in range(20)}
    assert len(nonces) == 20


def test_rejections_are_422_with_a_reason():
    c, st = client()
    call = next(s for s in st.series_list if s.kind == "call")
    r = c.post("/rfq", json={"instrument": {"type": "Put", "legs": [call.id]}, "side": "buy", "size": "100"})
    assert r.status_code == 422 and r.json()["detail"]["error"] == "invalid_instrument"
    put = next(s for s in st.series_list if s.kind == "put")
    r = c.post("/rfq", json={"instrument": {"type": "Put", "legs": [put.id]}, "side": "buy", "size": "1"})
    assert r.json()["detail"]["error"] == "size_out_of_range"
    r = c.post("/rfq", json={"instrument": {"type": "Put", "legs": [put.id]}, "side": "buy", "size": "100", "taker": "nope"})
    assert r.json()["detail"]["error"] == "bad_request"


def test_secondary_sides_on_option_tokens(monkeypatch):
    # sell_long is priced like a primary sell (the maker's bid), buy_back like a buy (its ask).
    # The clock is frozen so the four quotes see the same time to expiry even on a slow
    # machine (under faketime one RFQ can take seconds and move the price in the last digit).
    t0 = chain.now()
    monkeypatch.setattr(chain, "now", lambda: t0)
    c, st = client()
    put = next(s for s in st.series_list if s.kind == "put" and abs(s.strike - 0.11) < 1e-9)
    inst = {"type": "Put", "legs": [put.id]}
    out = {}
    for side in ("buy", "sell", "sell_long", "buy_back"):
        r = c.post("/rfq", json={"instrument": inst, "side": side, "size": "100"})
        assert r.status_code == 200, (side, r.text)
        out[side] = r.json()
    assert [out[s]["quote"]["side"] for s in ("buy", "sell", "sell_long", "buy_back")] == [0, 1, 2, 3]
    assert out["sell_long"]["unit_price"] == out["sell"]["unit_price"]
    assert out["buy_back"]["unit_price"] == out["buy"]["unit_price"]
    q = out["buy_back"]["quote"]
    quote = Quote(maker=q["maker"], instrument_type="Put", legs=tuple(q["instrument"]["legs"]), side=3, size=int(q["size"]),
                  premium=int(q["premium"]), valid_until=q["validUntil"], nonce=int(q["nonce"]), taker=None, underlying=0, expiry=q["expiry"])
    assert digest(M, quote, chain.PASSPHRASE).hex() == out["buy_back"]["digest"]
    r = c.post("/rfq", json={"instrument": inst, "side": "redeem", "size": "100"})
    assert r.status_code == 422


class SlowNetwork(server.State):
    """Counts the network reads a State makes, without a network."""

    def __init__(self):
        self.reads, self.fail = [], set()
        self.maker = MAKER
        self.spot, self.params, self.errors, self.book, self.book_at = {}, {}, {}, Book(), 0.0
        self.listed, self.listed_at, self.new_reads = {}, 0.0, []
        self.dep, self.src, self.market = {"oracle_guard": M}, MAKER, M
        self.hedger, self.hedge_wanted = Hedger([]), False
        self.http = self

    def get(self, url, params=None):
        self.note("book" if "inventory" in url else "series" if url.endswith("/series") else "one series")
        return self

    def raise_for_status(self):
        pass

    status_code = 200

    def json(self):
        row = {"id": 7, "asset": "XLM", "kind": "put", "strike": "0.1", "expiry": 1_900_000_000}
        return {"net": [], "vault": [], "series": [row], **row, "id": 8 if self.reads[-1] == "one series" else 7}

    def note(self, what):
        self.reads.append(what)
        if what in self.fail:
            raise RuntimeError("503 try again")


def test_a_quote_reads_nothing_from_the_network_while_the_background_keeps_up(monkeypatch):
    st, clock = SlowNetwork(), [1_800_000_000.0]
    monkeypatch.setattr(chain, "now", lambda: clock[0])
    monkeypatch.setattr(server.marketdata, "oracle_spot", lambda a, *_: (st.note(f"spot_{a}"), 0.11)[1])
    monkeypatch.setattr(chain, "read", lambda *_: (st.note("params"), {"min_size": 1})[1])

    def quote_reads():
        st.reads.clear()
        st.refresh_book()
        st.market_params("XLM")
        st.spot_of("XLM")
        st.series(7)  # listed, never quoted before
        st.book.series.clear()
        return list(st.reads)

    def background():
        st.refresh(st.index_inputs())
        st.refresh(st.chain_inputs())

    for _ in range(100):  # a request can land just before the next background round
        background()
        clock[0] += 9
        assert quote_reads() == []
    # the oracle fails: the last price serves until it is too old, then the request reads it itself
    st.fail = {"spot_XLM"}
    background()
    assert "503" in st.errors["spot_XLM"] and "spot_BTC" not in st.errors and "book" not in st.errors
    assert quote_reads() == []
    st.fail = set()
    clock[0] += server.SPOT_MAX_AGE
    assert quote_reads() == ["spot_XLM"]
    # a series listed since the last round is read once
    st.reads.clear()
    assert st.series(8).id == st.series(8).id == 8
    assert st.reads == ["one series"]


def test_health_shows_how_old_each_input_is():
    c, st = client()
    j = c.get("/health").json()
    assert set(j["spot_age_s"]) == {"XLM"} and j["series"]["known"] == len(st.series_list) and j["series"]["age_s"] < 5
    assert j["models"]["xlm_other_asof"] is None and j["started_at"].endswith("Z")


def test_a_series_listed_seconds_ago_is_read_from_the_market_and_made_up_ids_are_not(monkeypatch):
    st, clock, asked = SlowNetwork(), [1_800_000_000.0], []
    monkeypatch.setattr(chain, "now", lambda: clock[0])
    st.listed, st.status_code = {7: None}, 404  # the indexer knows ids up to 7 and answers 404 for the next one
    expiry = 1_800_432_000

    def read(contract, fn, args, src):
        asked.append(args[0].u32.uint32)
        if asked[-1] != 8:
            raise chain.SimulationFailed("Error(Contract, #6)")
        return {"id": 8, "underlying": 1, "kind": 1, "strike": 420_000_000_000, "expiry": expiry, "test": False}

    monkeypatch.setattr(chain, "read", read)
    s = st.series(8)
    assert (s.id, s.asset, s.kind, s.strike, s.expiry, s.test) == (8, "BTC", "put", 42_000.0, expiry, False)
    assert st.series(8) is s and asked == [8]  # kept
    # ids that can't exist yet never reach the RPC, and plausible ones only NEW_READS times a minute
    for sid in (5, 7 + server.NEW_IDS + 1, 999_999, *([9] * 50)):
        with pytest.raises(server.QuoteRejected, match="unknown_series"):
            st.series(sid)
    assert asked == [8] + [9] * (server.NEW_READS - 1)
    clock[0] += 61
    with pytest.raises(server.QuoteRejected):
        st.series(9)
    assert len(asked) == server.NEW_READS + 1
