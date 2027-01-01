"""RFQ HTTP server (FastAPI). Returns maker-signed quotes valid 30 s, priced by
the model, with the maker's inventory read from the indexer and its hedge read
from the hedge venue. Shapes are documented in docs/api.md."""

from __future__ import annotations

import gc
import json
import math
import os
import threading
import time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Literal

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from stellar_sdk import Address, Keypair

from . import chain, marketdata
from .black76 import YEAR_SECS
from .empirical import EmpiricalSurface
from .engine import Book, Engine, Instrument, QuoteRejected, Series, scaled_params, to_stroops, validate
from .hedge import Hedger, NoetherVenue
from .kvstore import state_for
from .quote import Quote, digest, sign
from .vol import BtcSurface, XlmSurface

QUOTE_TTL = int(os.environ.get("QUOTE_TTL_SECS", "30"))
INDEXER = os.environ.get("INDEXER_URL", "http://localhost:8782")
MAKER_ID = os.environ.get("MAKER_ID", "reference")
HEDGE_EVERY = int(os.environ.get("HEDGE_INTERVAL_SECS", "300"))
XLM_EVERY, BTC_EVERY = 3600, 600
# Background threads keep the spot, the book and the listed series fresh, so a quote request normally waits for no
# network call: the gateway drops a maker after 1.5 s. A request only reads them itself when they are older than the
# MAX_AGE, or when it names a series listed since the last round.
SPOT_EVERY, SPOT_MAX_AGE = 8, 20
BOOK_EVERY, BOOK_MAX_AGE = 10, 45
SERIES_EVERY, SERIES_MAX_AGE = 30, 120
# The agent lists an option on demand and asks for its price seconds later, before the indexer has it: ids just past the
# known ones are read from the market itself. Ids are sequential, so nothing further out can exist yet; and at most
# NEW_READS a minute, because anyone can call /rfq with made-up ids.
NEW_IDS, NEW_READS = 100, 30
DATA = Path(__file__).resolve().parents[2] / "data"
UNDERLYING = {"XLM": 0, "BTC": 1}


def maker_profile(maker_id: str = MAKER_ID) -> dict:
    """This process's entry in deployments/makers.json (address, signer, endpoint, strategy)."""
    path = Path(os.environ.get("MAKERS_FILE", chain.ROOT / "deployments" / "makers.json"))
    for m in json.loads(path.read_text())["makers"]:
        if m["id"] == maker_id:
            return m
    raise SystemExit(f"maker {maker_id!r} is not in {path}")


def port_of(profile: dict) -> int:
    # PORT (containers) > QUOTER_PORT > the port in the registry URL (local pm2)
    return int(os.environ.get("PORT") or os.environ.get("QUOTER_PORT") or profile["rfq_url"].rsplit(":", 1)[1].split("/")[0])


STARTED_AT = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())  # tells a new version from the one it replaces (scripts/aiven.ts)


class Inputs:
    """What pricing needs from outside: volatility models, spot, listed series, market parameters. Shared by the makers
    (one per process) and by the hosted makers (many in one process, hosted.py)."""

    def __init__(self) -> None:
        self.dep = chain.load_deployment()
        self.market = self.dep["market"]
        self.src = self.dep["admin"]  # any funded account works as simulation source
        self.http = httpx.Client(timeout=10.0)
        self.xlm: XlmSurface | EmpiricalSurface | None = None
        self.btc: BtcSurface | None = None
        self.xlm_model = "garch"
        self.xlm_other: XlmSurface | EmpiricalSurface | None = None  # the other makers' XLM model: our bids stay under it
        self.spot: dict[str, tuple[float, float]] = {}
        self.book = Book()
        self.listed: dict[int, Series] = {}  # every live series, in the indexer's order
        self.listed_at = 0.0
        self.new_reads: list[float] = []
        self.params: dict[str, dict] = {}
        self.errors: dict[str, str] = {}
        self.lock = threading.Lock()
        self._nonce = 0

    # --- model inputs -------------------------------------------------------
    def vol(self, asset: str, K: float, F: float, expiry: int, now: float) -> float:
        if asset == "XLM":
            if self.xlm is None:
                raise QuoteRejected("model_unavailable", "XLM vol model not loaded")
            return self.xlm.vol(K, F, max((expiry - now) / YEAR_SECS, 1e-6))
        if self.btc is None:
            raise QuoteRejected("model_unavailable", "BTC vol model not loaded")
        return self.btc.vol_at(K, F, expiry, now)

    def street(self, asset: str) -> list:
        """The other models our makers quote this asset with. BTC has one model for all three."""
        return [self.other_vol] if asset == "XLM" else []

    def other_vol(self, asset: str, K: float, F: float, expiry: int, now: float) -> float:
        if self.xlm_other is None:
            raise QuoteRejected("model_unavailable", "the other XLM model is not loaded")
        return self.xlm_other.vol(K, F, max((expiry - now) / YEAR_SECS, 1e-6))

    def spot_of(self, asset: str, max_age: float = SPOT_MAX_AGE) -> float:
        v = self.spot.get(asset)
        if v is None or chain.now() - v[1] > max_age:
            px = marketdata.oracle_spot(asset, self.dep["oracle_guard"], self.src)
            self.spot[asset] = (px, chain.now())
            return px
        return v[0]

    def next_nonce(self) -> int:
        with self.lock:
            self._nonce = max(self._nonce + 1, int(chain.now() * 1_000_000))
            return self._nonce

    def series(self, sid: int) -> Series:
        s = self.book.series.get(sid) or self.listed.get(sid)
        if s:
            self.book.series[sid] = s
            return s
        r = self.http.get(f"{INDEXER}/series/{sid}", params={"include_test": 1})
        if r.status_code == 404:
            s = self.new_series(sid)
            if s is None:
                raise QuoteRejected("unknown_series", f"series {sid}")
        else:
            r.raise_for_status()
            s = Series.from_api(r.json())
        self.book.series[sid] = s
        return s

    def new_series(self, sid: int) -> Series | None:
        """A series the indexer doesn't have yet, read from the market. None if there is none."""
        last, now = max(self.listed, default=0), chain.now()
        self.new_reads = [t for t in self.new_reads if t > now - 60]
        if not last < sid <= last + NEW_IDS or len(self.new_reads) >= NEW_READS:
            return None
        self.new_reads.append(now)
        try:
            v = chain.read(self.market, "series", [chain.u32(sid)], self.src)
        except Exception:  # noqa: BLE001 - not listed, or an RPC node a ledger behind: the taker may ask again
            return None
        return Series(id=sid, asset="XLM" if v["underlying"] == 0 else "BTC", kind="put" if v["kind"] == 1 else "call",
                      strike=int(v["strike"]) / 1e7, expiry=int(v["expiry"]), test=bool(v["test"]))

    def live_series(self, max_age: float = SERIES_MAX_AGE) -> list[Series]:
        if chain.now() - self.listed_at > max_age:
            r = self.http.get(f"{INDEXER}/series", params={"status": "live", "include_test": 1, "limit": 1000})
            r.raise_for_status()
            self.listed = {s.id: s for s in map(Series.from_api, r.json()["series"])}
            self.listed_at = chain.now()
        return list(self.listed.values())

    def market_params(self, asset: str) -> dict:
        if asset not in self.params:
            self.params[asset] = chain.read(self.market, "params", [chain.u32(UNDERLYING[asset])], self.src)
        return self.params[asset]

    # --- background ---------------------------------------------------------
    def models(self) -> tuple:
        return (("xlm", XLM_EVERY, self._load_xlm), ("btc", BTC_EVERY, self._load_btc), ("xlm_other", XLM_EVERY, self._load_xlm_other))

    def load_models(self) -> None:
        now = chain.now()
        for name, every, fn in self.models():
            surf = getattr(self, name)
            if surf is None or now - surf.asof > every:
                try:
                    fn()
                    self.errors.pop(name, None)
                except Exception as e:  # noqa: BLE001
                    self.errors[name] = str(e)[:300]
                    chain.log("model_refresh_failed", model=name, error=str(e)[:300])

    def chain_inputs(self) -> dict:
        return {**{f"spot_{a}": lambda a=a: self.spot_of(a, max_age=SPOT_EVERY) for a in UNDERLYING},
                **{f"params_{a}": lambda a=a: self.market_params(a) for a in UNDERLYING}}

    def refresh(self, inputs: dict) -> None:
        """What every quote needs from the network. One failing input doesn't stop the others."""
        for name, fn in inputs.items():
            try:
                fn()
                self.errors.pop(name, None)
            except Exception as e:  # noqa: BLE001
                self.errors[name] = str(e)[:300]

    def inputs_loop(self, inputs: dict) -> None:
        while True:
            self.refresh(inputs)
            time.sleep(2)

    def build_xlm(self, model: str) -> XlmSurface | EmpiricalSurface:
        return marketdata.build_xlm_empirical() if model == "empirical" else marketdata.build_xlm_surface(self.src)

    def _load_xlm(self) -> None:
        self.xlm = self.build_xlm(self.xlm_model)
        chain.log("model_loaded", model="xlm", **{k: v for k, v in self.xlm.describe().items() if k != "model"})

    def _load_xlm_other(self) -> None:
        self.xlm_other = self.build_xlm("garch" if self.xlm_model == "empirical" else "empirical")
        # a replaced surface holds itself through its own caches: without this, old ones pile up (Mistral: +10 MB a day)
        gc.collect()

    def _load_btc(self) -> None:
        self.btc = marketdata.build_btc_surface()
        chain.log("model_loaded", model="btc", source=self.btc.source, atm=[round(s.vol(0.0), 4) for _, s in self.btc.slices])


class State(Inputs):
    def __init__(self, profile: dict | None = None) -> None:
        super().__init__()
        self.profile = profile or maker_profile()
        strat = self.profile.get("strategy", {})
        self.xlm_model = strat.get("xlm_model", "garch")
        self.maker = self.profile["address"]
        self.name = self.profile["name"]
        # MM_SIGNER_SECRET is the reference maker's env name; others use MAKER_SIGNER_SECRET
        env = "MM_SIGNER_SECRET" if self.profile["id"] == "reference" else "MAKER_SIGNER_SECRET"
        self.signer = chain.secret_keypair(env, self.profile["signer_identity"])
        self.book_at = 0.0
        self.engine = Engine(self.vol, scaled_params(strat.get("spread_mult"), strat.get("cap_mult")), street=self.street)
        # hedging: the strategy says whether this maker hedges; HEDGE_ENABLED=0 turns it off
        self.hedge_wanted = bool(strat.get("hedge", False)) and os.environ.get("HEDGE_ENABLED", "1") == "1"
        venues = []
        if self.hedge_wanted:
            state = state_for(f"maker:{self.profile['id']}", "noether_positions", DATA / "noether-positions.json")
            venues.append(NoetherVenue(chain.secret_keypair("HEDGE_SECRET", "ombrelle-hedge"), DATA / "noether-positions.json", state))
        self.hedger = Hedger(venues)
        self.hedge_at = 0.0

    def refresh_book(self, force: bool = False, max_age: float = BOOK_MAX_AGE) -> None:
        if not force and chain.now() - self.book_at < max_age:
            return
        inv = self.http.get(f"{INDEXER}/quoter/inventory", params={"maker": self.maker}).json()
        net, series = {}, dict(self.book.series)
        for row in inv.get("net", []):
            s = Series.from_api(row["series"])
            series[s.id] = s
            net[s.id] = float(row["net_size"])
        vault = {v["token"]: float(v["balance"]) for v in inv.get("vault", [])}
        hedge = {a: rec["current"] for a, rec in self.hedger.last.items()}
        degraded = [a for a, rec in self.hedger.last.items() if rec.get("degraded")]
        # degraded = a maker that is meant to hedge cannot; an unhedged strategy
        # is priced for that already (smaller caps) and is not degraded
        self.book = Book(net=net, series=series, hedge_delta=hedge, vault=vault,
                         degraded=self.hedge_wanted and bool(degraded),
                         degraded_reason=("no hedge venue for " + ",".join(degraded)) if self.hedge_wanted and degraded else "")
        self.book_at = chain.now()

    def tick(self) -> None:
        now = chain.now()
        self.load_models()
        if self.hedger.venues and now - self.hedge_at > HEDGE_EVERY:
            self.hedge_at = now
            for v in self.hedger.venues:
                try:
                    if done := v.refill():
                        chain.log("hedge_refill", venue=v.name, result=done)
                except Exception as e:  # noqa: BLE001 - hedging goes on with what is left
                    chain.log("hedge_refill_failed", venue=v.name, error=str(e)[:300])
            for asset in ("XLM", "BTC"):
                try:
                    spot = self.spot_of(asset)
                    bd = self.engine.book_delta(self.book, asset, spot, now)
                    rec = self.hedger.rebalance(asset, bd)
                    chain.log("hedge", **{k: v for k, v in rec.items() if k != "venues"},
                              venue_status={k: v["reason"] or "ok" for k, v in rec["venues"].items()})
                except Exception as e:  # noqa: BLE001
                    prev = self.hedger.last.get(asset, {})
                    self.hedger.last[asset] = {"asset": asset, "degraded": True, "reason": f"hedge error: {str(e)[:200]}", "current": prev.get("current", 0.0)}
                    chain.log("hedge_failed", asset=asset, error=str(e)[:300])
                    self.hedge_at = now - HEDGE_EVERY + 30  # retry soon
            self.refresh_book(force=True)

    def index_inputs(self) -> dict:
        return {"book": lambda: self.refresh_book(max_age=BOOK_EVERY), "series": lambda: self.live_series(max_age=SERIES_EVERY)}

    def loop(self) -> None:
        while True:
            try:
                self.tick()
            except Exception as e:  # noqa: BLE001
                chain.log("tick_failed", error=str(e)[:300])
            time.sleep(5)


class InstrumentIn(BaseModel):
    type: Literal["Put", "CoveredCall", "CallSpread", "PutSpread"]
    legs: list[int] = Field(min_length=1, max_length=2)


SIDE_CODE = {"buy": 0, "sell": 1, "sell_long": 2, "buy_back": 3}  # market Side enum


class RfqIn(BaseModel):
    instrument: InstrumentIn
    # taker's side. Primary: buy (maker writes) / sell (maker buys). Secondary, on option tokens:
    # sell_long (a LONG holder sells it back: priced like sell, maker pays the bid) and
    # buy_back (a SHORT holder buys its obligation back: priced like buy, the maker takes the
    # SHORT and returns the pool collateral from its vault, so it needs the same collateral)
    side: Literal["buy", "sell", "sell_long", "buy_back"]
    size: str  # decimal, underlying units
    taker: str | None = None


def checked_request(st: Inputs, req: RfqIn) -> tuple[Instrument, float, int]:
    """The instrument and size asked for (float and stroops), or QuoteRejected."""
    try:
        size = float(Decimal(req.size))
    except InvalidOperation:
        raise QuoteRejected("bad_request", "size must be a decimal string")
    if not 0 < size < math.inf:
        raise QuoteRejected("bad_request", "size must be positive")
    if req.taker:
        try:
            Address(req.taker)
        except Exception:  # noqa: BLE001
            raise QuoteRejected("bad_request", "taker is not a valid address")
    inst = validate(req.instrument.type, [st.series(i) for i in req.instrument.legs])
    mp = st.market_params(inst.asset)
    size7 = to_stroops(size, up=False)
    if size7 < int(mp["min_size"]) or size7 > int(mp["max_size_per_fill"]):
        raise QuoteRejected("size_out_of_range", f"size must be in [{int(mp['min_size']) / 1e7}, {int(mp['max_size_per_fill']) / 1e7}]")
    return inst, size, size7


def signed_quote(st: Inputs, maker: str, signer: Keypair, req: RfqIn, inst: Instrument, size7: int, premium: int, now: float) -> tuple[Quote, dict]:
    """The quote and the fields every maker's answer has."""
    q = Quote(maker=maker, instrument_type=inst.type, legs=tuple(s.id for s in inst.legs), side=SIDE_CODE[req.side],
              size=size7, premium=premium, valid_until=int(now) + QUOTE_TTL, nonce=st.next_nonce(), taker=req.taker,
              underlying=UNDERLYING[inst.asset], expiry=inst.expiry)
    return q, {"quote": q.to_json(), "signature": sign(st.market, q, chain.PASSPHRASE, signer).hex(), "digest": digest(st.market, q, chain.PASSPHRASE).hex(),
               "market": st.market, "valid_for_s": QUOTE_TTL, "premium": f"{premium / 1e7:.7f}"}


def create_app(state: State | None = None, background: bool = True) -> FastAPI:
    st = state or State()
    app = FastAPI(title=f"Ombrelle maker: {getattr(st, 'name', 'reference')}")
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET", "POST"], allow_headers=["*"])
    if background:
        # three threads: loading a model or hedging takes seconds, and a slow indexer must not let the spot grow old
        threading.Thread(target=st.loop, daemon=True).start()
        for inputs in (st.index_inputs(), st.chain_inputs()):
            threading.Thread(target=st.inputs_loop, args=(inputs,), daemon=True).start()

    def priced_view(p) -> dict:
        g = p.greeks
        return {"mid": f"{p.mid:.7f}", "bid": None if p.bid is None else f"{p.bid:.7f}", "ask": f"{p.ask:.7f}",
                "half_spread": f"{p.half_spread:.7f}", "skew": f"{p.skew:.7f}", "spot": f"{p.spot:.7f}",
                "vols": [round(v, 4) for v in p.vols], "t_years": round(p.T, 6),
                "greeks": {"delta": round(g.delta, 6), "gamma": g.gamma, "vega": round(g.vega, 7), "theta": round(g.theta, 7)}}

    @app.get("/health")
    def health() -> dict:
        now = chain.now()
        ok = st.xlm is not None and st.btc is not None and now - st.book_at < 120
        return {"ok": ok, "started_at": STARTED_AT, "maker": st.maker, "name": getattr(st, "name", None), "market": st.market, "signer": st.signer.public_key,
                "strategy": getattr(st, "profile", {}).get("strategy"),
                "models": {"xlm_asof": st.xlm.asof if st.xlm else None, "btc_asof": st.btc.asof if st.btc else None,
                           "xlm_other_asof": st.xlm_other.asof if st.xlm_other else None},  # without it, no XLM bid
                "book_age_s": round(now - st.book_at, 1) if st.book_at else None,
                "spot_age_s": {a: round(now - v[1], 1) for a, v in list(st.spot.items())},
                "series": {"known": len(st.listed), "age_s": round(now - st.listed_at, 1) if st.listed_at else None},
                "degraded": st.book.degraded, "degraded_reason": st.book.degraded_reason, "errors": st.errors}

    @app.get("/model")
    def model() -> dict:
        return {"xlm": st.xlm.describe() if st.xlm else None, "btc": st.btc.describe() if st.btc else None}

    @app.get("/book")
    def book() -> dict:
        now = chain.now()
        out = {}
        for asset in ("XLM", "BTC"):
            try:
                spot = st.spot_of(asset)
                bd = st.engine.book_delta(st.book, asset, spot, now)
            except Exception as e:  # noqa: BLE001
                out[asset] = {"error": str(e)[:200]}
                continue
            h = st.hedger.last.get(asset, {})
            out[asset] = {"spot": f"{spot:.7f}", "option_delta": round(bd, 7), "hedge_delta": round(h.get("current", 0.0), 7),
                          "net_delta": round(bd + h.get("current", 0.0), 7), "hedge": {k: v for k, v in h.items() if k != "asset"}}
        return {"maker": st.maker, "degraded": st.book.degraded, "degraded_reason": st.book.degraded_reason,
                "vault": {k: f"{v:.7f}" for k, v in st.book.vault.items()},
                "positions": [{"series": sid, "net_size": f"{n:.7f}"} for sid, n in sorted(st.book.net.items())],
                "assets": out}

    @app.get("/surface")
    def surface(asset: Literal["XLM", "BTC"], expiry: int | None = None) -> dict:
        now = chain.now()
        rows = [s for s in st.live_series() if s.asset == asset and not s.test and expiry in (None, s.expiry)]
        spot = st.spot_of(asset)
        st.refresh_book()
        out = []
        for s in rows:
            if s.expiry - now < 600:
                continue
            try:
                # a BTC call can't be sold alone (no BTC to lock): it is priced as the leg of a call spread, and says so
                alone = s.kind == "put" or asset == "XLM"
                inst = validate("Put" if s.kind == "put" else "CoveredCall", [s]) if alone else Instrument("CoveredCall", (s,))
                p = st.engine.price(inst, spot, now, st.book)
            except QuoteRejected:
                continue
            # what a request could still get: a price with no room behind it would be a price nobody can have
            sell, buy = st.engine.room(s, p, st.book)
            out.append({"series": s.id, "kind": s.kind, "strike": f"{s.strike:.7f}", "expiry": s.expiry, "leg_only": not alone,
                        "vol": round(p.vols[0], 4), "delta": round(p.greeks.delta, 4),
                        "bid": None if p.bid is None else f"{p.bid:.7f}", "mid": f"{p.mid:.7f}", "ask": f"{p.ask:.7f}",
                        "bid_size": f"{to_stroops(buy, False) / 1e7:.7f}", "ask_size": f"{to_stroops(sell, False) / 1e7:.7f}"})
        return {"asset": asset, "spot": f"{spot:.7f}", "asof": int(now), "indicative": True, "series": out}

    @app.post("/rfq")
    def rfq(req: RfqIn) -> dict:
        now = chain.now()
        try:
            st.refresh_book()
            inst, size, size7 = checked_request(st, req)
            spot = st.spot_of(inst.asset)
            p = st.engine.price(inst, spot, now, st.book)
            taker_buys = req.side in ("buy", "buy_back")
            st.engine.check(inst, taker_buys, size, p, st.book, now)
            unit = p.ask if taker_buys else p.bid
            premium = to_stroops(unit * size, up=taker_buys)
            if premium <= 0:
                raise QuoteRejected("premium_too_small", "premium rounds to zero; increase size")
        except QuoteRejected as e:
            chain.log("quote_rejected", reason=e.reason, detail=e.detail, req=req.model_dump())
            raise HTTPException(status_code=422, detail={"error": e.reason, "detail": e.detail})
        q, answer = signed_quote(st, st.maker, st.signer, req, inst, size7, premium, now)
        view = priced_view(p)
        chain.log("quote_issued", nonce=q.nonce, instrument=inst.type, legs=list(q.legs), side=req.side, size=req.size,
                  premium=premium / 1e7, unit=unit, mid=p.mid, vols=p.vols, skew=p.skew, degraded=st.book.degraded, taker=req.taker)
        return {**answer, "unit_price": f"{unit:.7f}", "pricing": view, "degraded": st.book.degraded}

    app.state.quoter = st
    return app


def run() -> None:
    st = State()
    chain.log("maker_start", maker=st.profile["id"], name=st.name, address=st.maker, port=port_of(st.profile), hedge=st.hedge_wanted)
    # containers listen on every interface (HOST=0.0.0.0); locally only on loopback
    uvicorn.run(create_app(st), host=os.environ.get("HOST", "127.0.0.1"), port=port_of(st.profile), log_level="warning")


if __name__ == "__main__":
    run()
