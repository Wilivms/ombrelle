"""Delta hedging through pluggable hedge venues.

`HedgeVenue` is the interface; `NoetherVenue` is the only adapter, because
Noether is the only perp venue with callable testnet contracts (Zenex is
mainnet-only, Stellars Finance is dormant: see docs/research.md, decision D3).

`Hedger` picks the cheapest available venue, keeps the hedge within a capped
size, and reports `degraded` when no venue answers, so the engine widens
spreads and lowers caps.
"""

from __future__ import annotations

import json
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass, asdict
from pathlib import Path

import httpx
from stellar_sdk import Address, Keypair, scval

from . import chain
from .kvstore import JsonState


@dataclass(frozen=True)
class HedgePosition:
    venue: str
    id: int
    asset: str
    delta: float  # underlying units, signed (+ long)
    notional: float  # USD
    collateral: float  # USD
    entry_price: float


@dataclass(frozen=True)
class VenueStatus:
    available: bool
    reason: str = ""
    free_collateral: float = 0.0
    fee_bps: float = 0.0


class HedgeVenue(ABC):
    name: str

    @abstractmethod
    def status(self, asset: str) -> VenueStatus: ...

    @abstractmethod
    def price(self, asset: str) -> float: ...

    @abstractmethod
    def positions(self, asset: str) -> list[HedgePosition]: ...

    @abstractmethod
    def open(self, asset: str, delta: float, price: float) -> tuple[HedgePosition, str]:
        """Open a position of signed `delta` underlying units; returns (position, tx hash)."""

    @abstractmethod
    def close(self, pos: HedgePosition, price: float) -> str: ...

    def refill(self) -> str | None:
        """Top up the collateral when it runs low, if the venue has a way to. Returns what was done."""
        return None


class NoetherVenue(HedgeVenue):
    """Noether perps (testnet). Isolated positions opened directly on the market
    contract with `open_position`; collateral is Noether's own test USDC, taken
    from their public faucet into the `ombrelle-hedge` account."""

    name = "noether"
    GATEWAY = "https://noether-api.proudmeadow-533cf0d8.germanywestcentral.azurecontainerapps.io"
    FEE_BPS = 10.0  # measured: 0.1 % of notional on open
    LEVERAGE = 2
    SLIPPAGE = 0.01
    FAUCET = "https://testnet.noether.exchange/api/faucet/claim"  # the one their faucet page uses: 1,000 USDC a day
    LOW = 500.0  # free collateral under which we claim

    def __init__(self, kp: Keypair, state_file: Path, state: JsonState | None = None):
        self.kp = kp
        # Noether position ids we opened: a file locally, Postgres kv on Aiven
        self.state = state or JsonState("noether", "positions", state_file)
        self.http = httpx.Client(timeout=15.0, headers={"User-Agent": "ombrelle-quoter"})
        self.market = ""
        self.usdc = ""
        self._ids: list[int] = list(self.state.get([]))
        self._claimed = 0.0

    def _save(self) -> None:
        self.state.set(self._ids)

    def _contracts(self) -> None:
        h = self.http.get(f"{self.GATEWAY}/v1/health").json()
        if h.get("status") != "ok" or h.get("network") != "testnet":
            raise RuntimeError(f"gateway not ok: {h.get('status')}")
        c = h["contracts"]
        self.market = c["market"]["address"]
        self.usdc = c["usdcToken"]["address"]

    def status(self, asset: str) -> VenueStatus:
        try:
            self._contracts()
            src = self.kp.public_key
            risk = chain.read(self.market, "get_asset_risk", [scval.to_symbol(asset)], src)
            if not risk:
                return VenueStatus(False, f"{asset} not listed on Noether")
            if chain.read(self.market, "is_adl_active", [scval.to_symbol(asset)], src):
                return VenueStatus(False, "auto-deleveraging active")
            bal = int(chain.read(self.usdc, "balance", [Address(src).to_xdr_sc_val()], src)) / 1e7
            if bal < 10:
                return VenueStatus(False, f"hedge collateral too low ({bal:.2f} USDC)", bal)
            return VenueStatus(True, "", bal, self.FEE_BPS)
        except Exception as e:  # noqa: BLE001 - any failure means unavailable
            return VenueStatus(False, f"unreachable: {str(e)[:160]}")

    def refill(self) -> str | None:
        if not self.usdc:
            self._contracts()
        pk = self.kp.public_key
        free = int(chain.read(self.usdc, "balance", [Address(pk).to_xdr_sc_val()], pk)) / 1e7
        if free >= self.LOW or time.monotonic() - self._claimed < 6 * 3600 and self._claimed:
            return None
        self._claimed = time.monotonic()  # one try every six hours, whatever the answer
        j = self.http.post(self.FAUCET, json={"address": pk, "amount": 1000}, timeout=60.0).json()
        return f"claimed 1000 USDC, tx {j.get('txHash')}" if j.get("success") else f"refused: {str(j.get('error'))[:160]}"

    def price(self, asset: str) -> float:
        j = self.http.get(f"{self.GATEWAY}/v1/markets/{asset}/price").json()
        return int(j["price"]) / 1e7

    def positions(self, asset: str) -> list[HedgePosition]:
        if not self.market:
            self._contracts()
        # The chain is the source of truth: an open whose result was lost (RPC
        # timeout after submit) would otherwise stay invisible, and every later
        # open would fail with NetsToZero (#91).
        pk = self.kp.public_key
        on_chain = [int(i) for i in chain.read(self.market, "get_trader_position_ids", [Address(pk).to_xdr_sc_val()], pk) or []]
        out, alive = [], []
        for pid in sorted(set(self._ids) | set(on_chain)):
            p = chain.read(self.market, "get_position", [scval.to_uint64(pid)], self.kp.public_key)
            if not p:
                continue  # closed or liquidated
            alive.append(pid)
            if str(p["asset"]) != asset:
                continue
            entry = int(p["entry_price"]) / 1e7
            notional = int(p["size"]) / 1e7
            sign = 1.0 if int(p["direction"]) == 0 else -1.0
            out.append(HedgePosition(self.name, pid, asset, sign * notional / entry, notional, int(p["collateral"]) / 1e7, entry))
        if alive != self._ids:
            self._ids = alive
            self._save()
        return out

    def open(self, asset: str, delta: float, price: float) -> tuple[HedgePosition, str]:
        if not self.market:
            self._contracts()
        notional = abs(delta) * price
        collateral = int(notional / self.LEVERAGE * 1e7)
        direction = 0 if delta > 0 else 1
        acceptable = price * (1 + self.SLIPPAGE) if direction == 0 else price * (1 - self.SLIPPAGE)
        res, h = chain.invoke(self.market, "open_position", [
            Address(self.kp.public_key).to_xdr_sc_val(), scval.to_symbol(asset), scval.to_int128(collateral),
            scval.to_uint32(self.LEVERAGE), scval.to_uint32(direction), scval.to_int128(int(acceptable * 1e7)),
        ], self.kp)
        pid = int(res["id"])
        self._ids.append(pid)
        self._save()
        entry = int(res["entry_price"]) / 1e7
        n = int(res["size"]) / 1e7
        return HedgePosition(self.name, pid, asset, (1 if direction == 0 else -1) * n / entry, n, int(res["collateral"]) / 1e7, entry), h

    def close(self, pos: HedgePosition, price: float) -> str:
        # closing a long sells (accept >= price*(1-s)), closing a short buys (accept <= price*(1+s))
        acceptable = price * (1 - self.SLIPPAGE) if pos.delta > 0 else price * (1 + self.SLIPPAGE)
        _, h = chain.invoke(self.market, "close_position", [
            Address(self.kp.public_key).to_xdr_sc_val(), scval.to_uint64(pos.id), scval.to_int128(int(acceptable * 1e7)),
        ], self.kp)
        self._ids = [i for i in self._ids if i != pos.id]
        self._save()
        return h


@dataclass
class HedgeConfig:
    max_hedge: dict[str, float]  # |hedge delta| cap per asset (underlying units)
    min_trade_usd: float = 20.0  # don't trade below this notional
    band: float = 0.25  # rebalance when |target - current| > band * |target| (and > min_trade)


DEFAULT_HEDGE = HedgeConfig(max_hedge={"XLM": 20_000.0, "BTC": 0.05})


class Hedger:
    def __init__(self, venues: list[HedgeVenue], cfg: HedgeConfig = DEFAULT_HEDGE):
        self.venues = venues
        self.cfg = cfg
        self.last: dict[str, dict] = {}

    def pick(self, asset: str) -> tuple[HedgeVenue | None, dict[str, VenueStatus]]:
        st = {v.name: v.status(asset) for v in self.venues}
        ok = [v for v in self.venues if st[v.name].available]
        return (min(ok, key=lambda v: st[v.name].fee_bps) if ok else None), st

    def current(self, asset: str) -> tuple[float, list[HedgePosition]]:
        pos = [p for v in self.venues for p in v.positions(asset)]
        return sum(p.delta for p in pos), pos

    def rebalance(self, asset: str, book_delta: float, dry_run: bool = False) -> dict:
        """Move the hedge toward -book_delta (capped). Returns a decision record."""
        venue, st = self.pick(asset)
        cap = self.cfg.max_hedge[asset]
        target = max(-cap, min(cap, -book_delta))
        cur, pos = self.current(asset)
        rec: dict = {"asset": asset, "book_delta": book_delta, "target": target, "current": cur,
                     "venues": {k: asdict(v) for k, v in st.items()}, "actions": []}
        if venue is None:
            rec["degraded"] = True
            rec["reason"] = "no hedge venue available"
            self.last[asset] = rec
            return rec
        rec["degraded"] = False
        px = venue.price(asset)
        diff = target - cur
        if abs(diff) * px < self.cfg.min_trade_usd or abs(diff) <= self.cfg.band * abs(target):
            rec["reason"] = "within band"
            self.last[asset] = rec
            return rec
        # Venues are one-way per asset (Noether rejects an open against an open
        # position with NetsToZero, #91) and close whole positions only. So close
        # every position on the other side of the trade still needed; closing one
        # can flip that side, so repeat until none is left.
        open_pos = sorted(pos, key=lambda p: -abs(p.delta))
        while (p := next((p for p in open_pos if p.delta * diff < 0), None)) is not None:
            if not dry_run:
                h = next(v for v in self.venues if v.name == p.venue).close(p, px)
                rec["actions"].append({"close": p.id, "delta": p.delta, "tx": h})
            open_pos.remove(p)
            diff += p.delta
        if abs(diff) * px >= self.cfg.min_trade_usd:
            if dry_run:
                rec["actions"].append({"open": diff})
            else:
                newp, h = venue.open(asset, diff, px)
                rec["actions"].append({"open": newp.delta, "id": newp.id, "tx": h})
        rec["reason"] = "rebalanced"
        self.last[asset] = rec
        return rec
