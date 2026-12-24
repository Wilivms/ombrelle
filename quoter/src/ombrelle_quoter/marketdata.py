"""Market data: XLM daily candles (public CEX APIs), XLM hourly history from
Reflector (on-chain), BTC option marks from Deribit's public API, and the
Ombrelle oracle-guard spot."""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone

import httpx
import numpy as np

from . import chain, garch, svi
from .black76 import YEAR_SECS
from .empirical import EmpiricalSurface
from .vol import BtcSurface, XlmSurface

REFLECTOR_CEX = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"
HTTP = httpx.Client(timeout=20.0, headers={"User-Agent": "ombrelle-quoter"})
UNDERLYING = {"XLM": 0, "BTC": 1}


def oracle_spot(asset: str, guard: str, source: str) -> float:
    """Spot from oracle_guard (the same aggregation that settles), 14 dp."""
    return int(chain.read(guard, "spot", [chain.u32(UNDERLYING[asset])], source)) / 1e14


def _kraken() -> list[float]:
    r = HTTP.get("https://api.kraken.com/0/public/OHLC", params={"pair": "XLMUSD", "interval": 1440}).json()
    rows = next(v for k, v in r["result"].items() if k != "last")
    return [float(row[4]) for row in rows[:-1]]  # drop today's open candle


def _coinbase() -> list[float]:
    rows = HTTP.get("https://api.exchange.coinbase.com/products/XLM-USD/candles", params={"granularity": 86400}).json()
    rows = sorted(rows, key=lambda r: r[0])
    return [float(r[4]) for r in rows[:-1]]


def _binance() -> list[float]:
    rows = HTTP.get("https://api.binance.com/api/v3/klines", params={"symbol": "XLMUSDT", "interval": "1d", "limit": 1000}).json()
    return [float(r[4]) for r in rows[:-1]]


def xlm_daily_closes() -> tuple[list[float], str]:
    errors = []
    for name, f in (("kraken", _kraken), ("coinbase", _coinbase), ("binance", _binance)):
        try:
            c = f()
            if len(c) >= 120:
                return c[-730:], name
            errors.append(f"{name}: only {len(c)} candles")
        except Exception as e:  # noqa: BLE001 - try the next source
            errors.append(f"{name}: {e}")
    raise RuntimeError("no XLM candles: " + "; ".join(errors))


def reflector_rv_24h(source: str) -> float | None:
    """Annualised realised vol of the last 24 h of Reflector XLM prices, sampled
    hourly with `price(asset, t)` (`prices` returns at most 20 records)."""
    asset = chain.enum_tuple("Other", chain.scval.to_symbol("XLM"))
    last = int(chain.read(REFLECTOR_CEX, "last_timestamp", [], source))
    pts = []
    for i in range(25):
        p = chain.read(REFLECTOR_CEX, "price", [asset, chain.scval.to_uint64(last - i * 3600)], source)
        if p:
            pts.append((int(p["timestamp"]), int(p["price"])))
    if len(pts) < 12:
        return None
    pts.sort()
    r = np.diff(np.log([p for _, p in pts]))
    span = (pts[-1][0] - pts[0][0]) / 86400.0
    if span <= 0:
        return None
    return math.sqrt(float(np.sum(r * r)) / span * 365.0)


def build_xlm_surface(source: str) -> XlmSurface:
    closes, src = xlm_daily_closes()
    g = garch.fit(garch.log_returns(closes))
    try:
        rv = reflector_rv_24h(source)
    except Exception as e:  # noqa: BLE001 - Reflector is a floor, not required
        chain.log("reflector_rv_failed", error=str(e)[:200])
        rv = None
    return XlmSurface(garch=g, rv_24h=rv, asof=chain.now(), source=f"{src} daily closes ({len(closes)}) + reflector 24h hourly")


def xlm_long_history() -> tuple[list[float], str]:
    """Daily closes since 2018 (docs/data/replay-prices.json, Binance), continued to yesterday with Kraken's."""
    rows = json.loads((chain.ROOT / "docs/data/replay-prices.json").read_text())["rows"]
    closes = {r[0]: float(r[2]) for r in rows if r[2]}
    last, new = max(closes), 0
    try:
        r = HTTP.get("https://api.kraken.com/0/public/OHLC", params={"pair": "XLMUSD", "interval": 1440}).json()
        for row in next(v for k, v in r["result"].items() if k != "last")[:-1]:  # without today's open candle
            day = datetime.fromtimestamp(int(row[0]), timezone.utc).strftime("%Y-%m-%d")
            if day > last:
                closes[day], new = float(row[4]), new + 1
    except Exception as e:  # noqa: BLE001 - a few missing days change little: returns are weighted over years
        chain.log("xlm_history_not_extended", error=str(e)[:200], last=last)
    return [closes[d] for d in sorted(closes)], f"binance daily closes to {last} + {new} from kraken"


def build_xlm_empirical() -> EmpiricalSurface:
    closes, src = xlm_long_history()
    return EmpiricalSurface(closes, asof=chain.now(), source=src)


def deribit_expiry(code: str) -> int:
    d = datetime.strptime(code, "%d%b%y").replace(hour=8, tzinfo=timezone.utc)
    return int(d.timestamp())


def deribit_points(rows: list[dict], now: float) -> dict[int, tuple[float, list[float], list[float]]]:
    """Group OTM option marks by expiry: {expiry: (forward, k[], iv[])}."""
    out: dict[int, tuple[float, list[float], list[float]]] = {}
    for r in rows:
        try:
            _, exp, strike, cp = r["instrument_name"].split("-")
            e = deribit_expiry(exp)
            K, F, iv = float(strike), float(r["underlying_price"]), float(r["mark_iv"]) / 100.0
        except (KeyError, ValueError, TypeError):
            continue
        if e - now < 3600 or iv <= 0 or F <= 0:
            continue
        if (cp == "P" and K > F) or (cp == "C" and K < F):
            continue  # OTM only
        k = math.log(K / F)
        if abs(k) > 0.5:
            continue
        f0, ks, ivs = out.setdefault(e, (F, [], []))
        ks.append(k)
        ivs.append(iv)
    return out


def build_btc_surface(now: float | None = None) -> BtcSurface:
    now = chain.now() if now is None else now
    rows = HTTP.get("https://www.deribit.com/api/v2/public/get_book_summary_by_currency", params={"currency": "BTC", "kind": "option"}).json()["result"]
    slices, fits = [], {}
    for e, (F, ks, ivs) in sorted(deribit_points(rows, now).items()):
        if len(ks) < 5 or e - now > 45 * 86400:
            continue
        T = (e - now) / YEAR_SECS
        s = svi.fit(np.array(ks), np.array(ivs), T)
        if s.is_valid():
            slices.append((e, s))
            fits[e] = fit_error(s, ks, ivs)
    if not slices:
        raise RuntimeError("no valid BTC SVI slice from Deribit")
    return BtcSurface(slices=slices, asof=now, source=f"deribit {len(rows)} option marks, {len(slices)} expiries", fit=fits)


def fit_error(s: svi.Svi, ks: list[float], ivs: list[float]) -> dict:
    """SVI vol vs the Deribit mark vols it was fitted on, in vol points (0.01 = 1 vol pt)."""
    err = np.array([s.vol(k) - iv for k, iv in zip(ks, ivs)])
    return {"n": len(ks), "rmse_vol": float(np.sqrt(np.mean(err**2))), "max_abs_vol": float(np.max(np.abs(err))),
            "k_range": [float(min(ks)), float(max(ks))]}
