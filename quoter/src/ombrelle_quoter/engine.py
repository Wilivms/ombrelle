"""Quote engine: instrument value + Greeks, bid/ask with a spread floor,
inventory-aware skew, per-series / per-expiry caps, collateral checks, and a
degraded mode (wider spreads, lower caps) when no hedge venue is available.

All prices here are USD (= USDC) per 1 unit of underlying.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace

from .black76 import YEAR_SECS, Greeks, ZERO, black76

STROOP = 10_000_000  # 7 decimals


@dataclass(frozen=True)
class Series:
    id: int
    asset: str  # XLM | BTC
    kind: str  # call | put
    strike: float
    expiry: int
    test: bool = False

    @staticmethod
    def from_api(j: dict) -> "Series":
        return Series(int(j["id"]), j["asset"], j["kind"], float(j["strike"]), int(j["expiry"]), bool(j.get("test", False)))


@dataclass(frozen=True)
class AssetParams:
    vol_half_spread: float  # half-spread in vol points, converted with vega
    min_half_spread_frac: float  # half-spread >= this fraction of mid
    min_half_spread_spot: float  # half-spread >= this fraction of spot (per unit)
    series_cap: float  # max |maker net| per series after the trade (underlying units)
    expiry_cap: float  # max sum |maker net| over one expiry (underlying units)
    delta_cap: float  # residual delta that maps to a full skew (underlying units)
    skew_lambda: float = 1.0  # skew at delta_cap = lambda * base half-spread * |delta|


DEFAULT_PARAMS = {
    "XLM": AssetParams(vol_half_spread=0.03, min_half_spread_frac=0.05, min_half_spread_spot=0.0005,
                       series_cap=20_000, expiry_cap=60_000, delta_cap=50_000),
    "BTC": AssetParams(vol_half_spread=0.02, min_half_spread_frac=0.05, min_half_spread_spot=0.0005,
                       series_cap=0.10, expiry_cap=0.25, delta_cap=0.5),
}


def scaled_params(spread_mult: dict[str, float] | None = None, cap_mult: dict[str, float] | None = None,
                  base: dict[str, AssetParams] | None = None) -> dict[str, AssetParams]:
    """A maker strategy: the reference parameters with every half-spread term
    (vol points and both floors) times spread_mult and every cap times cap_mult."""
    out = {}
    for asset, p in (base or DEFAULT_PARAMS).items():
        sm = (spread_mult or {}).get(asset, 1.0)
        cm = (cap_mult or {}).get(asset, 1.0)
        if sm <= 0 or cm <= 0:
            raise ValueError(f"{asset}: spread_mult and cap_mult must be positive")
        out[asset] = AssetParams(vol_half_spread=p.vol_half_spread * sm, min_half_spread_frac=p.min_half_spread_frac * sm,
                                 min_half_spread_spot=p.min_half_spread_spot * sm, series_cap=p.series_cap * cm,
                                 expiry_cap=p.expiry_cap * cm, delta_cap=p.delta_cap * cm, skew_lambda=p.skew_lambda)
    return out


DEGRADED_SPREAD_MULT = 2.0
DEGRADED_CAP_MULT = 0.5
MIN_SECONDS_TO_EXPIRY = 600  # the market's cutoff is 60 s; we stop quoting 10 min before


class QuoteRejected(Exception):
    def __init__(self, reason: str, detail: str = ""):
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class Instrument:
    type: str  # Put | CoveredCall | CallSpread | PutSpread
    legs: tuple[Series, ...]

    @property
    def asset(self) -> str:
        return self.legs[0].asset

    @property
    def expiry(self) -> int:
        return self.legs[0].expiry

    def components(self) -> list[tuple[Series, float]]:
        """Signed vanilla legs held by the option HOLDER."""
        if self.type in ("Put", "CoveredCall"):
            return [(self.legs[0], 1.0)]
        lo, hi = sorted(self.legs, key=lambda s: s.strike)
        if self.type == "CallSpread":  # long K1 call, short K2 call
            return [(lo, 1.0), (hi, -1.0)]
        return [(hi, 1.0), (lo, -1.0)]  # PutSpread: long K2 put, short K1 put

    def max_payoff(self) -> float:
        """Per unit, in USD at any settlement price (collateral bound)."""
        if self.type == "Put":
            return self.legs[0].strike
        if self.type == "CoveredCall":
            return math.inf
        return abs(self.legs[1].strike - self.legs[0].strike)

    def collateral(self, size: float, spot: float) -> tuple[str, float]:
        if self.type == "CoveredCall":
            return "XLM", size
        return "USDC", self.max_payoff() * size


def validate(type_: str, legs: list[Series]) -> Instrument:
    if type_ in ("Put", "CoveredCall"):
        if len(legs) != 1:
            raise QuoteRejected("invalid_instrument", f"{type_} has one leg")
        s = legs[0]
        if type_ == "Put" and s.kind != "put":
            raise QuoteRejected("invalid_instrument", "Put leg must be a put series")
        if type_ == "CoveredCall" and (s.kind != "call" or s.asset != "XLM"):
            raise QuoteRejected("invalid_instrument", "CoveredCall leg must be an XLM call series")
    elif type_ in ("CallSpread", "PutSpread"):
        if len(legs) != 2:
            raise QuoteRejected("invalid_instrument", "spreads have two legs [K1, K2]")
        a, b = legs
        want = "call" if type_ == "CallSpread" else "put"
        if a.kind != want or b.kind != want or a.asset != b.asset or a.expiry != b.expiry or not a.strike < b.strike:
            raise QuoteRejected("invalid_instrument", f"{type_} needs two {want} series, same asset/expiry, K1 < K2")
    else:
        raise QuoteRejected("invalid_instrument", f"unknown type {type_}")
    return Instrument(type_, tuple(legs))


@dataclass
class Book:
    """Maker state relevant to pricing (from the indexer + hedge venue)."""
    net: dict[int, float] = field(default_factory=dict)  # series id -> maker net size (+ long)
    series: dict[int, Series] = field(default_factory=dict)
    hedge_delta: dict[str, float] = field(default_factory=dict)  # asset -> hedge position delta
    vault: dict[str, float] = field(default_factory=dict)  # token -> free vault balance
    degraded: bool = False
    degraded_reason: str = ""


@dataclass(frozen=True)
class Priced:
    mid: float
    bid: float | None
    ask: float
    half_spread: float
    skew: float
    greeks: Greeks  # holder's greeks per unit
    vols: tuple[float, ...]
    spot: float
    T: float


class Engine:
    def __init__(self, vol_fn, params: dict[str, AssetParams] | None = None, street=None):
        """vol_fn(asset, K, F, expiry, now) -> annualised vol. street(asset): the vol_fns of the other models quoting it here."""
        self.vol_fn = vol_fn
        self.street = street or (lambda asset: ())
        self.params = params or DEFAULT_PARAMS

    def leg_greeks(self, s: Series, spot: float, now: float, vol_fn=None) -> tuple[Greeks, float]:
        T = max((s.expiry - now) / YEAR_SECS, 0.0)
        vol = (vol_fn or self.vol_fn)(s.asset, s.strike, spot, s.expiry, now)
        return black76(spot, s.strike, T, vol, s.kind == "call"), vol

    def value(self, inst: Instrument, spot: float, now: float) -> tuple[Greeks, tuple[float, ...]]:
        g, vols = ZERO, []
        for s, w in inst.components():
            lg, v = self.leg_greeks(s, spot, now)
            g = g + lg.scale(w)
            vols.append(v)
        return g, tuple(vols)

    def street_low(self, inst: Instrument, spot: float, now: float) -> float | None:
        """The lowest value another model gives this instrument (inf without another model, None if one can't answer).
        Every maker sells at its own model's value or above, so a bid at or below this one can't be sold a maker's ask."""
        try:
            return min((sum(w * self.leg_greeks(s, spot, now, fn)[0].price for s, w in inst.components())
                        for fn in self.street(inst.asset)), default=math.inf)
        except QuoteRejected:
            return None

    def book_delta(self, book: Book, asset: str, spot: float, now: float) -> float:
        """Maker option delta per asset (underlying units), before hedges."""
        d = 0.0
        for sid, n in book.net.items():
            s = book.series.get(sid)
            if s is None or s.asset != asset or s.expiry <= now or n == 0:
                continue
            d += n * self.leg_greeks(s, spot, now)[0].delta
        return d

    def price(self, inst: Instrument, spot: float, now: float, book: Book) -> Priced:
        p = self.params[inst.asset]
        g, vols = self.value(inst, spot, now)
        mid = g.price
        mult = DEGRADED_SPREAD_MULT if book.degraded else 1.0
        hs = mult * max(abs(g.vega) * p.vol_half_spread, p.min_half_spread_frac * mid, p.min_half_spread_spot * spot)
        resid = self.book_delta(book, inst.asset, spot, now) + book.hedge_delta.get(inst.asset, 0.0)
        # reservation price: if the maker is long delta, instruments with positive
        # holder delta (that the maker would sell) get cheaper, negative ones dearer.
        x = max(-1.0, min(1.0, resid / p.delta_cap))
        skew = -p.skew_lambda * x * g.delta * hs
        r = mid + skew
        ask = r + hs
        bid = r - hs
        cap = inst.max_payoff()
        ask = min(ask, cap)
        low = self.street_low(inst, spot, now)
        bid = None if low is None else min(bid, low)
        bid = bid if bid is not None and 0 < bid < ask else None
        T = max((inst.expiry - now) / YEAR_SECS, 0.0)
        return Priced(mid=mid, bid=bid, ask=max(ask, 0.0), half_spread=hs, skew=skew, greeks=g, vols=vols, spot=spot, T=T)

    def check(self, inst: Instrument, taker_buys: bool, size: float, priced: Priced, book: Book, now: float) -> None:
        """Raise QuoteRejected if the trade breaks a cap or the maker can't fund it."""
        if any(s.test for s in inst.legs):
            raise QuoteRejected("test_series", "TEST MODE series are not quoted")
        if inst.expiry - now < MIN_SECONDS_TO_EXPIRY:
            raise QuoteRejected("too_close_to_expiry", f"{int(inst.expiry - now)} s left")
        p = self.params[inst.asset]
        cm = DEGRADED_CAP_MULT if book.degraded else 1.0
        sign = -1.0 if taker_buys else 1.0  # maker's change per holder unit
        for s, w in inst.components():
            after = book.net.get(s.id, 0.0) + sign * w * size
            if abs(after) > p.series_cap * cm + 1e-12:
                raise QuoteRejected("series_cap", f"series {s.id}: maker net would be {after:g} (cap {p.series_cap * cm:g})")
        exp_total = sum(abs(n) for sid, n in book.net.items() if (s := book.series.get(sid)) and s.asset == inst.asset and s.expiry == inst.expiry)
        added = sum(abs(w) * size for _, w in inst.components())
        if exp_total + added > p.expiry_cap * cm + 1e-12:
            raise QuoteRejected("expiry_cap", f"expiry {inst.expiry}: {exp_total + added:g} > cap {p.expiry_cap * cm:g}")
        if taker_buys:
            token, amount = inst.collateral(size, priced.spot)
            if book.vault.get(token, 0.0) < amount:
                raise QuoteRejected("maker_collateral", f"needs {amount:.4f} {token}, vault has {book.vault.get(token, 0.0):.4f}")
        else:
            if priced.bid is None:
                raise QuoteRejected("no_bid", "the model's bid is not positive")
            if book.vault.get("USDC", 0.0) < priced.bid * size:
                raise QuoteRejected("maker_premium", "vault cannot pay the premium")

    def room(self, s: Series, priced: Priced, book: Book) -> tuple[float, float]:
        """How much of this one option the maker can still sell and buy, under the same limits as `check`."""
        p = self.params[s.asset]
        cm = DEGRADED_CAP_MULT if book.degraded else 1.0
        net, inst = book.net.get(s.id, 0.0), Instrument("Put" if s.kind == "put" else "CoveredCall", (s,))
        held = sum(abs(n) for sid, n in book.net.items() if (x := book.series.get(sid)) and x.asset == s.asset and x.expiry == s.expiry)
        left = p.expiry_cap * cm - held
        token, per_unit = inst.collateral(1.0, priced.spot)
        sell = min(p.series_cap * cm + net, left, book.vault.get(token, 0.0) / per_unit)
        buy = min(p.series_cap * cm - net, left, book.vault.get("USDC", 0.0) / priced.bid) if priced.bid else 0.0
        return max(sell, 0.0), max(buy, 0.0)


def to_stroops(x: float, up: bool) -> int:
    v = x * STROOP
    return int(math.ceil(v - 1e-6)) if up else int(math.floor(v + 1e-6))


__all__ = ["Series", "Instrument", "Book", "Engine", "Priced", "QuoteRejected", "validate", "to_stroops", "replace"]
