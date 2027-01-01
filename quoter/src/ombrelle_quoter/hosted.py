"""Hosted makers (DECISIONS E24): one owner, one vault, one set of rules each. We only run the program.

The owner's account signs `join_as_maker(quote key, URL)`. Both come from a hash of the owner's address and the exact
rules, so that signature is the owner's approval of these rules and no others. Changing or pausing them is another
signature, and the contract then stops accepting the previous key: quotes under the old rules die at that moment.

    version   = sha256(owner, rules)          in the URL: PUBLIC_URL/h/<version>
    quote key = HMAC(HOSTED_MASTER_SECRET, version)      never stored, recomputed after a restart

A quote key can only sign quotes, so the most an owner can lose is what is in its vault.
Every price is the reference model's, moved by the rules. No LLM here.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator
from stellar_sdk import Address, Keypair

from . import chain
from .engine import DEFAULT_PARAMS, MIN_SECONDS_TO_EXPIRY, AssetParams, Book, Engine, Instrument, QuoteRejected, Series, to_stroops, validate
from .kvstore import _KV_DDL, _pg_url
from .server import DATA, INDEXER, SERIES_EVERY, STARTED_AT, Inputs, RfqIn, checked_request, signed_quote

DAY = 86_400
MAKERS_EVERY, VAULT_MAX_AGE = 15, 60  # seconds
KEEP_DRAFT = 7 * DAY  # rules nobody signed for are forgotten after this
MAX_DRAFTS, MAX_DRAFTS_PER_OWNER = 5000, 200  # past these the oldest draft goes; sending the same rules again brings it back
NO_CAP = 1e30


class Rules(BaseModel):
    """What the owner confirms. Whole numbers only: their hash must be the same everywhere."""

    model_config = ConfigDict(extra="forbid", strict=True)
    assets: list[Literal["XLM", "BTC"]] = Field(min_length=1, max_length=2)
    instruments: list[Literal["Put", "CoveredCall", "CallSpread", "PutSpread"]] = Field(min_length=1, max_length=4)
    # the maker's side. sell: it writes the option and locks USDC. buy: it pays the premium
    sides: list[Literal["sell", "buy"]] = Field(min_length=1, max_length=2)
    vol_markup_pct: int = Field(ge=-30, le=200)  # sells at the reference volatility + this, buys at - this
    half_spread_pct: int = Field(ge=1, le=50)  # added to (or taken from) the model price
    max_quote_usdc: int = Field(ge=1, le=100_000)  # locked, or paid, by one quote
    max_in_use_usdc: int = Field(ge=1, le=1_000_000)  # locked by all open options together
    max_tenor_days: int = Field(ge=1, le=70)
    paused: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> "Rules":
        for name in ("assets", "instruments", "sides"):
            object.__setattr__(self, name, sorted(set(getattr(self, name))))  # one order, one hash
        if "CoveredCall" in self.instruments and "buy" not in self.sides:
            raise ValueError("a hosted maker holds USDC only: it can buy covered calls, not write them")
        if self.instruments == ["CoveredCall"] and self.assets == ["BTC"]:
            raise ValueError("covered calls exist on XLM only")
        if self.max_quote_usdc > self.max_in_use_usdc:
            raise ValueError("max_quote_usdc is more than max_in_use_usdc")
        return self


def version_of(owner: str, rules: Rules) -> str:
    text = json.dumps({"domain": "ombrelle.hosted.v1", "owner": owner, "rules": rules.model_dump()}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()[:32]


@dataclass
class Version:
    owner: str
    rules: Rules
    created_at: int
    joined: bool = False  # the owner signed for it at least once


@dataclass
class Vault:
    usdc: float
    locked: float  # USDC behind the options it wrote
    at: float


class Versions:
    """Rules by version, in memory and in Postgres (table kv, ns "hosted"), or a file on a developer's machine."""

    def __init__(self, url: str | None = None, file: Path = DATA / "hosted.json") -> None:
        self.url, self.file, self.lock = _pg_url(url) if url else None, file, threading.Lock()
        self.rows: dict[str, Version] = {}
        if self.url:
            import psycopg

            with psycopg.connect(self.url, connect_timeout=15) as c:
                c.execute(_KV_DDL)
                raw = dict(c.execute("SELECT k, v FROM kv WHERE ns = 'hosted' ORDER BY (v->>'created_at')::bigint").fetchall())
        else:
            raw = json.loads(file.read_text()) if file.exists() else {}
        for k, v in raw.items():
            self.rows[k] = Version(v["owner"], Rules(**v["rules"]), v["created_at"], v["joined"])

    def save(self, version: str, v: Version | None) -> None:
        """Stored first, then used. None forgets it."""
        with self.lock:
            doc = v and {"owner": v.owner, "rules": v.rules.model_dump(), "created_at": v.created_at, "joined": v.joined}
            if self.url:
                import psycopg

                with psycopg.connect(self.url, connect_timeout=15) as c:
                    if doc is None:
                        c.execute("DELETE FROM kv WHERE ns = 'hosted' AND k = %s", (version,))
                    else:
                        c.execute("INSERT INTO kv (ns, k, v, updated_at) VALUES ('hosted', %s, %s::jsonb, now()) "
                                  "ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v, updated_at = now()", (version, json.dumps(doc)))
            rows = {k: x for k, x in self.rows.items() if k != version} | ({version: v} if v else {})
            if not self.url:
                self.file.parent.mkdir(parents=True, exist_ok=True)
                self.file.write_text(json.dumps({k: {"owner": x.owner, "rules": x.rules.model_dump(), "created_at": x.created_at, "joined": x.joined} for k, x in rows.items()}))
            self.rows = rows


class Hosted(Inputs):
    def __init__(self, master: bytes, public_url: str, versions: Versions) -> None:
        super().__init__()
        self.setup(master, public_url, versions)

    def setup(self, master: bytes, public_url: str, versions: Versions) -> None:
        if len(master) < 32:
            raise ValueError("HOSTED_MASTER_SECRET: 32 bytes at least")
        self.master, self.public_url, self.versions = master, public_url.rstrip("/"), versions
        self.reference = Engine(self.vol, DEFAULT_PARAMS, street=self.street)
        self.live: dict[str, str] = {}  # owner -> the version its on-chain URL names
        self.live_at = 0.0
        self.vaults: dict[str, Vault] = {}
        self.recent: dict[str, deque] = {}  # owner -> last answers, for its owner to see

    # --- identity -----------------------------------------------------------
    def key(self, version: str) -> Keypair:
        return Keypair.from_raw_ed25519_seed(hmac.new(self.master, b"ombrelle hosted quote key " + version.encode(), hashlib.sha256).digest())

    def url(self, version: str) -> str:
        return f"{self.public_url}/h/{version}"

    def view(self, version: str) -> dict:
        v = self.versions.rows[version]
        return {"version": version, "owner": v.owner, "rules": v.rules.model_dump(), "created_at": v.created_at, "joined": v.joined,
                "quote_key": self.key(version).raw_public_key().hex(), "rfq_url": self.url(version), "live": self.live.get(v.owner) == version}

    def create(self, owner: str, rules: Rules) -> dict:
        try:
            Address(owner)
        except Exception:  # noqa: BLE001
            raise HTTPException(400, {"error": "bad_owner", "detail": "a G... or C... address"})
        version, now = version_of(owner, rules), int(chain.now())
        if version not in self.versions.rows:
            # anyone can send drafts for any address: never refuse, or a stranger could keep an owner from changing its rules
            drafts = [k for k, v in self.versions.rows.items() if not v.joined]  # oldest first
            mine = [k for k in drafts if self.versions.rows[k].owner == owner]
            for full, limit in ((mine, MAX_DRAFTS_PER_OWNER), (drafts, MAX_DRAFTS)):
                if len(full) >= limit and full[0] in self.versions.rows:
                    self.versions.save(full[0], None)
            self.versions.save(version, Version(owner, rules, now))
        return self.view(version)

    # --- price --------------------------------------------------------------
    def engine(self, rules: Rules, selling: bool) -> Engine:
        """The reference model at the owner's volatility, with the owner's spread. No inventory skew. The one limit the owner
        doesn't set: it never buys above what our models say, or anyone could sell it what our makers offer (DECISIONS E29)."""
        m = 1 + rules.vol_markup_pct / 100
        m = m if selling else 1 / m
        s = rules.half_spread_pct / 100
        p = {a: AssetParams(vol_half_spread=0.0, min_half_spread_frac=s, min_half_spread_spot=0.0, series_cap=NO_CAP, expiry_cap=NO_CAP, delta_cap=NO_CAP) for a in DEFAULT_PARAMS}
        return Engine(lambda *a: self.vol(*a) * m, p, street=lambda asset: [self.vol, *self.street(asset)])

    def unit(self, rules: Rules, inst: Instrument, selling: bool, now: float) -> float:
        p = self.engine(rules, selling).price(inst, self.spot_of(inst.asset), now, Book())
        price = p.ask if selling else p.bid
        if price is None:
            raise QuoteRejected("no_bid", "no price above zero, or a model is not loaded")
        return price

    def vault(self, owner: str) -> Vault:
        v = self.vaults.get(owner)
        return v if v and chain.now() - v.at < VAULT_MAX_AGE else self.read_vault(owner)

    def read_vault(self, owner: str) -> Vault:
        r = self.http.get(f"{INDEXER}/makers/{owner}")
        r.raise_for_status()
        j = r.json()
        usdc = lambda rows, k: sum(float(x[k]) for x in rows if x["token"] == "USDC")  # noqa: E731
        v = self.vaults[owner] = Vault(usdc(j["vault"], "balance"), usdc(j["locked_as_writer"], "amount"), chain.now())
        return v

    def quote(self, version: str, req: RfqIn) -> dict:
        v, now = self.versions.rows[version], chain.now()
        rules, selling = v.rules, req.side in ("buy", "buy_back")
        if rules.paused:
            raise QuoteRejected("paused", "paused by its owner")
        if self.live.get(v.owner) != version:
            raise QuoteRejected("not_live", "its owner's account doesn't name these rules on-chain")
        inst, size, size7 = checked_request(self, req)
        if inst.asset not in rules.assets or inst.type not in rules.instruments or ("sell" if selling else "buy") not in rules.sides or (selling and inst.type == "CoveredCall"):
            raise QuoteRejected("not_in_rules", f"this maker doesn't {'sell' if selling else 'buy'} {inst.asset} {inst.type}")
        if any(s.test for s in inst.legs):
            raise QuoteRejected("test_series", "TEST MODE series are not quoted")
        if inst.expiry - now < MIN_SECONDS_TO_EXPIRY:
            raise QuoteRejected("too_close_to_expiry", f"{int(inst.expiry - now)} s left")
        if inst.expiry - now > rules.max_tenor_days * DAY:
            raise QuoteRejected("max_tenor", f"at most {rules.max_tenor_days} days")
        unit = self.unit(rules, inst, selling, now)
        premium = to_stroops(unit * size, up=selling)
        if premium <= 0:
            raise QuoteRejected("premium_too_small", "increase size")
        used = inst.collateral(size, 0.0)[1] if selling else premium / 1e7
        if used > rules.max_quote_usdc:
            raise QuoteRejected("max_quote", f"{used:.2f} USDC, at most {rules.max_quote_usdc} per quote")
        vault = self.vault(v.owner)
        if selling and vault.locked + used > rules.max_in_use_usdc:
            raise QuoteRejected("max_in_use", f"{vault.locked:.2f} USDC in use, at most {rules.max_in_use_usdc}")
        if used > vault.usdc:
            raise QuoteRejected("maker_collateral", f"needs {used:.2f} USDC, vault has {vault.usdc:.2f}")
        _, answer = signed_quote(self, v.owner, self.key(version), req, inst, size7, premium, now)
        self.note(v.owner, req, premium=answer["premium"])
        return {**answer, "unit_price": f"{unit:.7f}", "pricing": {}, "degraded": False}

    def note(self, owner: str, req: RfqIn, **outcome) -> None:
        self.recent.setdefault(owner, deque(maxlen=20)).appendleft(
            {"at": int(chain.now()), "instrument": req.instrument.model_dump(), "side": req.side, "size": req.size, **outcome})

    # --- what the owner sees before signing, and after ------------------------
    def samples(self, rules: Rules) -> list[dict]:
        """The owner's price next to the reference model's, on real listed options its rules cover: for each asset,
        instrument and side, a short, a middle and the longest expiry, at the strike nearest 95 % of spot (105 % for calls)."""
        out, now = [], chain.now()
        for asset in rules.assets:
            spot = self.spot_of(asset)
            rows = [s for s in self.live_series() if s.asset == asset and not s.test and 3600 < s.expiry - now <= rules.max_tenor_days * DAY]
            for type_ in rules.instruments:
                if type_ == "CoveredCall" and asset == "BTC":
                    continue
                kind, target = ("put", 0.95) if type_.startswith("Put") else ("call", 1.05)
                chains: dict[int, list[Series]] = {}
                for s in rows:
                    if s.kind == kind:
                        chains.setdefault(s.expiry, []).append(s)
                expiries = sorted(e for e, x in chains.items() if len(x) >= (2 if "Spread" in type_ else 1))
                for e in dict.fromkeys(expiries[i] for i in ((0, len(expiries) // 2, -1) if expiries else ())):
                    x = sorted(chains[e], key=lambda s: s.strike)
                    i = min(range(len(x)), key=lambda i: abs(x[i].strike - target * spot))
                    if "Spread" in type_:
                        i = max(1, i) if kind == "put" else min(i, len(x) - 2)
                    legs = [x[i]] if "Spread" not in type_ else ([x[i - 1], x[i]] if kind == "put" else [x[i], x[i + 1]])
                    inst = validate(type_, legs)
                    model = self.reference.price(inst, spot, now, Book())
                    for side in rules.sides:
                        selling = side == "sell"
                        if selling and type_ == "CoveredCall":
                            continue
                        try:
                            mine, ref = self.unit(rules, inst, selling, now), model.ask if selling else model.bid
                        except QuoteRejected:
                            continue
                        if model.mid <= 0 or ref is None:
                            continue
                        worse = mine < ref - 1e-12 if selling else mine > ref + 1e-12  # for the owner
                        losing = selling and mine < model.mid  # it can't buy above the model
                        out.append({"asset": asset, "instrument": type_, "side": side, "legs": [s.id for s in legs], "strikes": [f"{s.strike:.7f}" for s in legs], "expiry": e,
                                    "your_price": f"{mine:.7f}", "reference_price": f"{ref:.7f}", "model_value": f"{model.mid:.7f}",
                                    "vs_reference_pct": round((mine / ref - 1) * 100, 1), "worse_than_reference": worse, "worse_than_model_value": losing})
        return out

    def preview(self, rules: Rules, capital: float) -> dict:
        s = self.samples(rules)
        warnings = []
        if any(x["worse_than_model_value"] for x in s):
            warnings.append({"code": "loses_on_average", "detail": "At these prices our reference model expects this maker to lose money on some options."})
        elif any(x["worse_than_reference"] for x in s):
            warnings.append({"code": "below_reference", "detail": "Some of these prices are better for buyers than our reference maker's: more trades, less paid for the risk."})
        if not s:
            warnings.append({"code": "nothing_listed", "detail": "No listed option fits these rules today."})
        if rules.max_quote_usdc > capital:
            warnings.append({"code": "quote_over_capital", "detail": "One quote may use more than the working capital: the vault will stop it."})
        return {"samples": s, "warnings": warnings, "working_capital_usdc": capital, "max_loss_usdc": capital,
                "max_loss_note": "Everything deposited beyond the 100 USDC bond can be lost, and never more. The bond comes back when you leave.",
                "hosted_key_note": "The key we hold can only sign quotes. If it were stolen or our program failed, the worst case is the same: the vault."}

    def owner_view(self, owner: str) -> dict:
        mine = sorted((k for k, v in self.versions.rows.items() if v.owner == owner), key=lambda k: -self.versions.rows[k].created_at)
        live = self.live.get(owner)
        out = {"owner": owner, "live": self.view(live) if live else None, "versions": [self.view(k) for k in mine[:10]],
               "recent_quotes": list(self.recent.get(owner, []))}
        if live:
            v = self.vault(owner)
            out |= {"vault": {"usdc": f"{v.usdc:.7f}", "in_use_usdc": f"{v.locked:.7f}"}, "samples": self.samples(self.versions.rows[live].rules)}
        return out

    # --- background ---------------------------------------------------------
    def refresh_makers(self) -> None:
        """Which rules are in force: the ones named by the URL each owner has on-chain (the indexer's list of joins)."""
        if chain.now() - self.live_at < MAKERS_EVERY:
            return
        r = self.http.get(f"{INDEXER}/makers", params={"open": 1})
        r.raise_for_status()
        live = {}
        for m in r.json()["makers"]:
            base, _, version = str(m.get("rfq_url") or "").rpartition("/h/")
            v = self.versions.rows.get(version)
            if base == self.public_url and v and v.owner == m["address"]:
                live[v.owner] = version
                if not v.joined:
                    v.joined = True
                    self.versions.save(version, v)
        self.live, self.live_at = live, chain.now()
        for owner in live:
            self.read_vault(owner)
        for k, v in list(self.versions.rows.items()):
            if not v.joined and v.created_at < chain.now() - KEEP_DRAFT:
                self.versions.save(k, None)

    def models_loop(self) -> None:
        while True:
            self.load_models()
            time.sleep(5)

    def start(self) -> None:
        index = {"makers": self.refresh_makers, "series": lambda: self.live_series(max_age=SERIES_EVERY)}
        threading.Thread(target=self.models_loop, daemon=True).start()
        for inputs in (index, self.chain_inputs()):
            threading.Thread(target=self.inputs_loop, args=(inputs,), daemon=True).start()


class CreateIn(BaseModel):
    owner: str
    rules: Rules


class PreviewIn(BaseModel):
    rules: Rules
    capital_usdc: float = Field(gt=0, le=1_000_000)


def create_app(h: Hosted, token: str | None = None) -> FastAPI:
    app = FastAPI(title="Ombrelle hosted makers")

    def internal(x_ombrelle_internal: str = Header("")) -> None:
        # who may write is decided by the owner's signature on-chain; this only keeps callers behind the gateway's limits
        if token and not hmac.compare_digest(x_ombrelle_internal.encode(), token.encode()):
            raise HTTPException(403, {"error": "forbidden", "detail": "served through the gateway (/api/hosted/...)"})

    def ready() -> bool:
        return h.xlm is not None and h.btc is not None and chain.now() - h.live_at < 180

    @app.get("/health")
    def health() -> dict:
        return {"ok": ready(), "started_at": STARTED_AT, "live": len(h.live), "versions": len(h.versions.rows), "store": "postgres" if h.versions.url else "file",
                "spot_age_s": {a: round(chain.now() - v[1], 1) for a, v in list(h.spot.items())}, "errors": h.errors}

    def known(version: str) -> Version:
        v = h.versions.rows.get(version)
        if not v:
            raise HTTPException(404, {"error": "unknown_maker"})
        return v

    @app.get("/h/{version}/health")
    def maker_health(version: str) -> dict:
        v = known(version)
        return {"ok": ready() and h.live.get(v.owner) == version and not v.rules.paused, "maker": v.owner, "paused": v.rules.paused, "market": h.market,
                "quote_key": h.key(version).raw_public_key().hex(), "rules": v.rules.model_dump(), "label": "owner's rules and funds, hosted by Ombrelle"}

    @app.post("/h/{version}/rfq")
    def rfq(version: str, req: RfqIn) -> dict:
        v = known(version)
        try:
            return h.quote(version, req)
        except QuoteRejected as e:
            if h.live.get(v.owner) == version:
                h.note(v.owner, req, refused=e.reason, detail=e.detail)
            raise HTTPException(422, {"error": e.reason, "detail": e.detail})

    @app.post("/versions", dependencies=[Depends(internal)])
    def create(b: CreateIn) -> dict:
        return h.create(b.owner, b.rules)

    @app.post("/preview", dependencies=[Depends(internal)])
    def preview(b: PreviewIn) -> dict:
        return {"rules": b.rules.model_dump(), **h.preview(b.rules, b.capital_usdc)}

    @app.get("/owners/{owner}", dependencies=[Depends(internal)])
    def owner(owner: str) -> dict:
        return h.owner_view(owner)

    return app


def run() -> None:
    h = Hosted(bytes.fromhex(os.environ["HOSTED_MASTER_SECRET"]), os.environ.get("PUBLIC_URL", ""), Versions(os.environ.get("DATABASE_URL")))
    h.start()
    port = int(os.environ.get("PORT", "8788"))
    chain.log("hosted_start", versions=len(h.versions.rows), port=port, public_url=h.public_url)
    uvicorn.run(create_app(h, os.environ.get("INTERNAL_TOKEN")), host=os.environ.get("HOST", "127.0.0.1"), port=port, log_level="warning")


if __name__ == "__main__":
    run()
