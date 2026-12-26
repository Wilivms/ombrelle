"""Hosted makers: the owner's signature decides the rules, the rules decide the price, the vault bounds the loss."""
import json
import os
import threading

import pytest
from fastapi.testclient import TestClient
from hypothesis import given, settings, strategies as st
from pydantic import ValidationError
from stellar_sdk import Keypair, StrKey

from ombrelle_quoter import chain, hosted
from ombrelle_quoter.engine import Book, QuoteRejected, validate
from ombrelle_quoter.hosted import Hosted, Rules, Vault, Versions, version_of
from ombrelle_quoter.quote import Quote, digest
from helpers import grid, vol_fn

OWNER = StrKey.encode_contract(b"\x07" * 32)
OTHER = StrKey.encode_contract(b"\x08" * 32)
MASTER = b"\x01" * 32
URL = "https://hosted.example"
CAREFUL = dict(assets=["XLM"], instruments=["Put"], sides=["sell"], vol_markup_pct=25, half_spread_pct=10, max_quote_usdc=50, max_in_use_usdc=200, max_tenor_days=7, paused=False)


def rules(**kw):
    return Rules(**{**CAREFUL, **kw})


class Offline(Hosted):
    def __init__(self, tmp, usdc=200.0, locked=0.0):
        self.market = "CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P"
        now = chain.now()
        self.listed, self.listed_at = {s.id: s for s in grid(now)}, now
        self.book, self.errors, self.lock, self._nonce, self.new_reads = Book(), {}, threading.Lock(), 0, []
        self.params = {a: {"min_size": 100_000_000, "max_size_per_fill": 1_000_000_000_000} for a in ("XLM", "BTC")}
        self.spot = {"XLM": (0.113, 1e18), "BTC": (88_000.0, 1e18)}
        self.setup(MASTER, URL + "/", Versions(file=tmp / "hosted.json"))
        self.usdc, self.locked, self.other = usdc, locked, 1.0

    def vol(self, *a):
        return vol_fn(*a)

    def other_vol(self, *a):
        return vol_fn(*a) * self.other

    def vault(self, owner):
        return Vault(self.usdc, self.locked, chain.now())

    def join(self, owner, r):
        """What the owner's join_as_maker does, seen through the indexer."""
        v = self.create(owner, r)["version"]
        self.live[owner] = v
        return v


@pytest.fixture
def h(tmp_path):
    return Offline(tmp_path)


def client(h, token=None):
    return TestClient(hosted.create_app(h, token))


def put(h, strike=0.11, nth=0):
    x = [s for s in h.listed.values() if s.kind == "put" and abs(s.strike - strike) < 1e-9]
    return sorted(x, key=lambda s: s.expiry)[nth]


def ask(c, v, sid, size="100", side="buy", type_="Put"):
    return c.post(f"/h/{v}/rfq", json={"instrument": {"type": type_, "legs": [sid]}, "side": side, "size": size})


def test_the_version_is_the_owner_and_the_exact_rules():
    v = version_of(OWNER, rules())
    assert v == version_of(OWNER, rules()) and len(v) == 32
    assert len({v, version_of(OTHER, rules()), version_of(OWNER, rules(vol_markup_pct=24)), version_of(OWNER, rules(paused=True))}) == 4
    a, b = rules(assets=["XLM", "BTC"], sides=["buy", "sell"]), rules(assets=["BTC", "XLM", "XLM"][:2], sides=["sell", "buy"])
    assert version_of(OWNER, a) == version_of(OWNER, b), "the order of a list changes nothing"


@pytest.mark.parametrize("bad", [
    dict(vol_markup_pct=-31), dict(vol_markup_pct=12.5), dict(half_spread_pct=0), dict(max_tenor_days=0), dict(max_quote_usdc=0), dict(max_quote_usdc=201),
    dict(assets=[]), dict(assets=["ETH"]), dict(sides=["steal"]), dict(instruments=["CoveredCall"]), dict(assets=["BTC"], instruments=["CoveredCall"], sides=["buy"]),
    dict(withdraw_to="GABC"), dict(paused="no"),
])
def test_impossible_rules_are_refused(bad):
    with pytest.raises(ValidationError):
        rules(**bad)


def test_a_quote_is_signed_by_the_key_of_these_rules(h):
    v = h.join(OWNER, rules())
    s, c = put(h), client(h)
    j = ask(c, v, s.id).json()
    q = j["quote"]
    assert q["maker"] == OWNER and q["side"] == 0
    quote = Quote(OWNER, "Put", (s.id,), 0, int(q["size"]), int(q["premium"]), q["validUntil"], int(q["nonce"]), None, 0, s.expiry)
    assert digest(h.market, quote, chain.PASSPHRASE).hex() == j["digest"]
    key = Keypair.from_raw_ed25519_public_key(bytes.fromhex(h.view(v)["quote_key"]))
    key.verify(bytes.fromhex(j["digest"]), bytes.fromhex(j["signature"]))


def test_rules_nobody_signed_for_get_no_quote_and_no_shared_key(h):
    """Someone else can draft rules for the owner's address. They have another key, and nothing on-chain names it."""
    v, c = h.join(OWNER, rules()), client(h)
    evil = c.post("/versions", json={"owner": OWNER, "rules": {**CAREFUL, "vol_markup_pct": -30}}).json()
    assert not evil["live"] and evil["quote_key"] != h.view(v)["quote_key"]
    assert ask(c, evil["version"], put(h).id).json()["detail"]["error"] == "not_live"
    assert ask(c, v, put(h).id).status_code == 200, "the owner's rules still quote"


def test_new_rules_replace_the_old_ones_at_once(h):
    old, c = h.join(OWNER, rules()), client(h)
    new = h.join(OWNER, rules(vol_markup_pct=60))
    a = ask(c, new, put(h).id).json()
    assert ask(c, old, put(h).id).json()["detail"]["error"] == "not_live"
    assert float(a["premium"]) > 0 and h.key(old).public_key != h.key(new).public_key


def test_a_restart_changes_nothing(h, tmp_path):
    v = h.join(OWNER, rules())
    again = Offline(tmp_path)
    assert again.versions.rows[v].rules == rules() and again.versions.rows[v].owner == OWNER
    assert again.key(v).public_key == h.key(v).public_key
    assert h.key(v).secret not in (tmp_path / "hosted.json").read_text()


@pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="needs Postgres")
def test_versions_survive_in_postgres():
    url = os.environ["TEST_DATABASE_URL"]
    a, v = Versions(url), version_of(OWNER, rules())
    a.save(v, hosted.Version(OWNER, rules(), 5))
    assert Versions(url).rows[v] == hosted.Version(OWNER, rules(), 5)
    a.save(v, None)
    assert v not in Versions(url).rows


def test_every_rule_is_applied(h):
    c = client(h)

    def why(r, sid=None, **kw):
        res = ask(c, h.join(OWNER, r), sid or put(h).id, **kw)
        return res.json()["detail"]["error"] if res.status_code == 422 else res.status_code

    assert why(rules()) == 200
    assert why(rules(), side="buy_back") == 200
    assert why(rules(), side="sell") == "not_in_rules"
    assert why(rules(sides=["buy", "sell"]), side="sell") == 200
    assert why(rules(assets=["BTC"])) == "not_in_rules"
    assert why(rules(instruments=["PutSpread"])) == "not_in_rules"
    assert why(rules(max_quote_usdc=10)) == "max_quote"  # 100 puts at 0.11 lock 11 USDC
    assert why(rules(max_tenor_days=1), sid=put(h, nth=3).id) == "max_tenor"
    assert why(rules(paused=True)) == "paused"
    call = next(s for s in h.listed.values() if s.kind == "call")
    assert why(rules(instruments=["CoveredCall", "Put"], sides=["buy", "sell"]), sid=call.id, type_="CoveredCall") == "not_in_rules", "it can't write one: no XLM"
    assert why(rules(instruments=["CoveredCall", "Put"], sides=["buy", "sell"]), sid=call.id, type_="CoveredCall", side="sell") == 200
    h.locked = 195.0
    assert why(rules()) == "max_in_use"
    h.locked, h.usdc = 0.0, 5.0
    assert why(rules()) == "maker_collateral", "never more than the vault"


def test_the_preview_says_when_the_price_is_below_the_reference(h):
    # hours before expiry the reference's minimum spread is most of its price, and careful rules can be under it
    h.listed = {k: s for k, s in h.listed.items() if s.expiry - chain.now() > 2 * 86_400}
    codes = lambda r: [w["code"] for w in h.preview(r, 200)["warnings"]]  # noqa: E731
    assert codes(rules()) == []
    assert codes(rules(vol_markup_pct=0, half_spread_pct=2)) == ["below_reference"]
    assert codes(rules(vol_markup_pct=-30, half_spread_pct=1)) == ["loses_on_average"]
    assert codes(rules(max_quote_usdc=200, vol_markup_pct=40)) == [] and "quote_over_capital" in [w["code"] for w in h.preview(rules(), 20)["warnings"]]
    p = h.preview(rules(), 200)
    assert p["max_loss_usdc"] == 200 and all(float(x["your_price"]) > float(x["reference_price"]) for x in p["samples"])
    bid = h.preview(rules(sides=["buy"], vol_markup_pct=-30, half_spread_pct=1), 200)
    assert bid["samples"] and all(float(x["your_price"]) <= float(x["model_value"]) for x in bid["samples"]), "no rules make it buy above the model"


@pytest.mark.parametrize("markup", [-30, 0, 40])
def test_it_never_buys_above_what_one_of_our_makers_sells_at(h, markup):
    inst, now = validate("Put", [put(h, nth=3)]), chain.now()
    r, alone = rules(sides=["buy"], vol_markup_pct=markup, half_spread_pct=1), h.reference.price(inst, 0.113, now, Book()).mid
    h.other = 0.6  # the other makers' model finds it cheaper, and they sell from there up
    cheap = h.engine(r, False).street_low(inst, 0.113, now)
    assert cheap < alone and h.unit(r, inst, False, now) <= cheap
    h.other = 1.5
    assert h.unit(r, inst, False, now) <= alone

    def missing(*a):
        raise QuoteRejected("model_unavailable", "not loaded")
    h.other_vol = missing
    with pytest.raises(QuoteRejected, match="no_bid|model"):
        h.unit(r, inst, False, now)
    assert h.unit(r, inst, True, now) > 0, "it still sells"


def test_the_preview_is_the_price_it_then_quotes(h, monkeypatch):
    now = chain.now()
    monkeypatch.setattr(chain, "now", lambda: now)  # a second of time value is already a tick near expiry
    r = rules(sides=["buy", "sell"], max_tenor_days=3)
    v, c = h.join(OWNER, r), client(h)
    for x in h.preview(r, 200)["samples"]:
        j = ask(c, v, x["legs"][0], side="buy" if x["side"] == "sell" else "sell").json()
        assert float(j["unit_price"]) == pytest.approx(float(x["your_price"]), rel=1e-4)


def test_writes_need_the_gateway(h):
    c = client(h, "secret")
    body = {"owner": OWNER, "rules": CAREFUL}
    assert c.post("/versions", json=body).status_code == 403
    assert c.post("/versions", json=body, headers={"x-ombrelle-internal": "secret"}).status_code == 200
    assert c.get(f"/owners/{OWNER}").status_code == 403
    assert c.post("/versions", json={**body, "owner": "me"}, headers={"x-ombrelle-internal": "secret"}).status_code == 400


def test_a_flood_of_drafts_never_blocks_the_owner(h, monkeypatch):
    monkeypatch.setattr(hosted, "MAX_DRAFTS_PER_OWNER", 5)
    v = h.join(OWNER, rules())
    h.versions.rows[v].joined = True
    for n in range(20):
        h.create(OWNER, rules(max_quote_usdc=n + 1))
    assert v in h.versions.rows and len(h.versions.rows) <= 6
    assert h.create(OWNER, rules(vol_markup_pct=80))["version"] in h.versions.rows


def test_live_rules_come_from_the_chain(h, monkeypatch):
    mine, theirs = h.create(OWNER, rules())["version"], h.create(OTHER, rules())["version"]

    class R:
        def __init__(self, j): self.j = j
        def raise_for_status(self): pass
        def json(self): return self.j

    class Http:
        def get(self, url, params=None):
            if params == {"open": 1}:
                return R({"makers": [{"address": OWNER, "rfq_url": f"{URL}/h/{mine}"}, {"address": OWNER[:-1] + "X", "rfq_url": f"{URL}/h/{theirs}"},
                                     {"address": "G1", "rfq_url": "https://elsewhere.example/h/" + theirs}, {"address": "G2", "rfq_url": None}]})
            return R({"vault": [{"token": "USDC", "balance": "150.0"}, {"token": "XLM", "balance": "9"}], "locked_as_writer": [{"token": "USDC", "amount": "11"}]})

    h.http, h.live_at = Http(), 0
    h.refresh_makers()
    assert h.live == {OWNER: mine} and h.versions.rows[mine].joined and not h.versions.rows[theirs].joined
    assert (h.vaults[OWNER].usdc, h.vaults[OWNER].locked) == (150.0, 11.0)
    assert json.loads(h.versions.file.read_text())[mine]["joined"]


@settings(max_examples=60, deadline=None)
@given(st.integers(-30, 200), st.integers(1, 50), st.integers(0, 4))
def test_prices_follow_the_rules(tmp_path_factory, markup, spread, nth):
    h = Offline(tmp_path_factory.mktemp("h"))
    inst, now = validate("Put", [put(h, nth=nth)]), chain.now()
    r = rules(sides=["buy", "sell"], vol_markup_pct=markup, half_spread_pct=spread)
    ask_ = h.unit(r, inst, True, now)
    assert 0 < ask_ <= inst.max_payoff()
    dearer = r.model_copy(update={"vol_markup_pct": markup + 5})
    assert h.unit(dearer, inst, True, now) >= ask_
    if markup >= 0:
        assert h.unit(r, inst, False, now) < h.reference.price(inst, 0.113, now, Book()).mid <= ask_
