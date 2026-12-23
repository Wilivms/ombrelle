"""Replay Protect and Earn on real XLM history, priced by the quoter's own code.

    cd quoter && PYTHONPATH=src uv run python ../scripts/replay.py            # recompute docs/replay.md from docs/data/replay-prices.json
    cd quoter && PYTHONPATH=src uv run python ../scripts/replay.py --fetch    # download the prices again first (Binance public data)

Hold XLM and buy a put 10 % under the price, or sell a call 5 % over it, for 5 days. Each option is priced at
08:00 UTC with ombrelle_quoter (GARCH fitted on the closes known at that moment, smile, risk premium, spread) and
settled on the 08:00 UTC price of its expiry day. Nothing after the purchase is used to price it.
Then the same fall over 70 days, covered either by fourteen 5-day puts in a row or by one put to the end date.
"""

from __future__ import annotations

import json
import math
import sys
import time
import urllib.request
from concurrent.futures import ProcessPoolExecutor
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

from ombrelle_quoter import garch
from ombrelle_quoter.engine import Book, Engine, Series, validate
from ombrelle_quoter.vol import XlmSurface

ROOT = Path(__file__).resolve().parent.parent
PRICES = ROOT / "docs/data/replay-prices.json"
DAY = 86_400
TERM = 5  # days: the longest daily expiry the venue lists
LONG = 70  # days: about the furthest expiry the venue lists, what "until March" buys
FLOOR = 0.90  # agent/src/policy.ts DEFAULTS.putStrikePct
CAP = 1.05  # agent/src/policy.ts DEFAULTS.callStrikePct
HISTORY = 1000  # daily closes the live quoter loads
CRASHES = ["2020-03-12", "2021-05-19", "2021-09-07", "2024-12-09", "2025-10-10"]


def fetch() -> None:
    """Hourly XLMUSDT candles, reduced to what the replay needs: the 08:00 price, the daily close, the daily low."""
    start, rows = 1_514_764_800_000, []
    end = int(time.time() // DAY * DAY * 1000)
    while start < end:
        url = f"https://data-api.binance.vision/api/v3/klines?symbol=XLMUSDT&interval=1h&startTime={start}&endTime={end - 1}&limit=1000"
        page = json.load(urllib.request.urlopen(url, timeout=30))
        if not page:
            break
        rows += page
        start = page[-1][0] + 1
    days: dict[int, dict] = {}
    for t, o, _h, low, c, *_ in rows:
        d = days.setdefault(t // 1000 // DAY, {"at8": None, "close": None, "low": math.inf})
        d["close"], d["low"] = float(c), min(d["low"], float(low))
        if t // 1000 % DAY == 8 * 3600:
            d["at8"] = float(o)
    out = [[datetime.fromtimestamp(k * DAY, UTC).strftime("%Y-%m-%d"), v["at8"], v["close"], v["low"]] for k, v in sorted(days.items())]
    PRICES.write_text(json.dumps({"source": "Binance XLMUSDT, 1h candles", "columns": ["day", "price 08:00 UTC", "close", "low"], "rows": out}, separators=(",", ":")) + "\n")


def fast_filter(r, omega, alpha, beta, v0):
    """garch._filter without the Python loop: 2,500 fits in minutes instead of hours."""
    x = np.concatenate([[v0], omega + alpha * r * r])
    return lfilter([1.0], [1.0, -beta], x)


def premiums(closes: list[float], spot: float, at: int) -> tuple[float, float, float, float]:
    """Per XLM: what the reference quoter would have charged for the put, paid for the call, the put's vol, and the 70-day put."""
    surface = XlmSurface(garch=garch.fit(garch.log_returns(closes[-HISTORY:])))
    engine = Engine(lambda _a, k, f, expiry, now: surface.vol(k, f, (expiry - now) / (365 * DAY)))
    put = validate("Put", [Series(1, "XLM", "put", spot * FLOOR, at + TERM * DAY)])
    call = validate("CoveredCall", [Series(2, "XLM", "call", spot * CAP, at + TERM * DAY)])
    far = validate("Put", [Series(3, "XLM", "put", spot * FLOOR, at + LONG * DAY)])
    p = engine.price(put, spot, at, Book())
    return p.ask, engine.price(call, spot, at, Book()).bid or 0.0, p.vols[0], engine.price(far, spot, at, Book()).ask


def known_at(rows: list, i: int) -> tuple[list[float], float, int]:
    """What the quoter knows on day i at 08:00 UTC: the closes before it and the price now. Nothing later."""
    at = int(datetime.fromisoformat(rows[i][0]).replace(tzinfo=UTC).timestamp()) + 8 * 3600
    return [r[2] for r in rows[:i] if r[2]] + [rows[i][1]], rows[i][1], at


def quote_day(args):
    garch._filter = fast_filter
    return premiums(*args)


def pct(x: float, digits: int = 1) -> str:
    return f"{'−' if x < 0 else '+'}{abs(x) * 100:.{digits}f} %"


# what each way of holding XLM returns over one 5-day term, as a fraction of the price at the start
WAYS = {
    "Hold XLM": lambda t: t["move"],
    "Hold + put (Protect)": lambda t: t["move"] - t["cost"] + t["paid"],
    "Hold + covered call (Earn)": lambda t: t["move"] + t["income"] - t["given_up"],
    "Hold + both (collar)": lambda t: t["move"] - t["cost"] + t["paid"] + t["income"] - t["given_up"],
}


def mean(xs) -> float:
    xs = list(xs)
    return sum(xs) / len(xs)


def summary(trades: list[dict], way) -> dict:
    """Every start day counts once; compounding is done on the five separate 5-day calendars."""
    r = np.array([way(t) for t in trades])
    return {"mean": r.mean(), "sd": r.std(), "worst": r.min(), "worst_day": trades[int(r.argmin())]["day"],
            "wealth": sorted(float(np.prod(1 + r[o::TERM])) for o in range(TERM))}


def long_falls(px, asks: dict[int, tuple[float, float]]) -> dict:
    """70 days covered by fourteen 5-day puts, each 10 % under that day's price, or by one put to the end date.
    `asks[i]` is (5-day, 70-day) ask on day i, as a fraction of that day's price. Results are fractions of the first price."""
    out = []
    for i in asks:
        rolls = range(i, i + LONG, TERM)
        if not px(i + LONG) or any(j not in asks for j in rolls):
            continue
        end = px(i + LONG) / px(i)
        cost = sum(asks[j][0] * px(j) for j in rolls) / px(i)
        paid = sum(max(FLOOR * px(j) - px(j + TERM), 0.0) for j in rolls) / px(i)
        out.append({"bare": end - 1, "rolled": end - 1 + paid - cost, "one": max(end, FLOOR) - 1 - asks[i][1],
                    "rolled_cost": cost, "one_cost": asks[i][1], "held": end + paid >= FLOOR})
    falls = [t for t in out if t["bare"] < FLOOR - 1]
    return {"windows": len(out), "falls": len(falls), "held": mean(t["held"] for t in falls),
            "median": {k: float(np.median([t[k] for t in falls])) for k in ("bare", "rolled", "one")},
            "worst": {k: min(t[k] for t in falls) for k in ("bare", "rolled", "one")},
            "cost": {k: mean(t[f"{k}_cost"] for t in out) for k in ("rolled", "one")}}


def report(res: dict) -> str:
    a, w, far = res["average"], res["ways"], res["long"]
    lines = [
        "# Replay: what the options would have done on real XLM prices",
        "",
        f"Generated by `scripts/replay.py` from [real prices](data/replay-prices.json) ({res['source']}). {res['trades']:,} trades, one started every day from {res['from']} to {res['to']}.",
        "",
        "**No XLM option traded in those years, so the premiums are not market prices.** They are what our own reference quoter would have asked, with only the data known that day. "
        "The XLM prices are real. Results are per 5-day term, premium included.",
        "",
        "## In the crashes",
        "A put 10 % under the price, bought on any of the five days that leave it running on the day of the crash. Average of the five.",
        "",
        "| Crash | Lowest that day | Hold XLM | With the put | Put price |",
        "|---|---:|---:|---:|---:|",
        *[f"| {c['day']} | {pct(c['low'])} | {pct(c['bare'])} | {pct(c['protected'])} | {c['cost'] * 100:.1f} % |" for c in res["crashes"]],
        "",
        f"The worst 5 days of the whole period started on {w['Hold XLM']['worst_day']}: {pct(res['worst']['bare'])} without the put, {pct(res['worst']['protected'])} with it. "
        f"The put caps the fall at 10 % plus its price, and its price rises after a shock: the worst result with a put is {pct(w['Hold + put (Protect)']['worst'])} (started {w['Hold + put (Protect)']['worst_day']}, when the put alone cost {res['worst']['dearest'] * 100:.1f} %).",
        "",
        "## What it costs the rest of the time",
        "| Per 5 days, in % of the XLM held | Put 10 % under | Call 5 % over |",
        "|---|---:|---:|",
        f"| Premium | {a['cost'] * 100:.2f} paid | {a['income'] * 100:.2f} received |",
        f"| Payout | {a['paid'] * 100:.2f} received | {a['given_up'] * 100:.2f} given up |",
        "",
        f"- **The put returned {a['paid'] / a['cost'] * 100:.0f} % of its price.** The rest is what insurance costs, and part of it is our model: it adds 10 % to the volatility, a skew that makes puts dearer, and a spread, while XLM jumped up more than it assumes and fell less.",
        f"- **The call sold for {a['income'] / a['given_up'] * 100:.0f} % of what it gave up.** It doesn't beat holding on average; it halves the swings.",
        "",
        "| Rolled without a break | Average | Typical swing | Worst 5 days | 1 becomes (five calendars) |",
        "|---|---:|---:|---:|---:|",
        *[f"| {k} | {pct(v['mean'], 2)} | ±{v['sd'] * 100:.1f} % | {pct(v['worst'])} | {v['wealth'][0]:.2f} to {v['wealth'][-1]:.2f} |" for k, v in w.items()],
        "",
        "Earn ends higher than holding only because smaller swings compound better. It relies on our own quoter's bids and on reinvesting everything, so it is not a yield to expect.",
        "",
        "## Why Protect buys one put to the date, not a new one every week",
        f"A put that is replaced every 5 days follows the price down: each new one starts 10 % under a lower price. We covered {LONG} days both ways, from each of {far['windows']:,} start days. "
        f"In {far['falls']:,} of them XLM ended more than 10 % down.",
        "",
        f"| When XLM fell more than 10 % in {LONG} days | Hold XLM | Fourteen 5-day puts | One {LONG}-day put |",
        "|---|---:|---:|---:|",
        f"| Kept the floor of the first day, premium aside | never | {far['held'] * 100:.0f} % of the time | always |",
        f"| Median result | {pct(far['median']['bare'])} | {pct(far['median']['rolled'])} | {pct(far['median']['one'])} |",
        f"| Worst result | {pct(far['worst']['bare'])} | {pct(far['worst']['rolled'])} | {pct(far['worst']['one'])} |",
        f"| Average price, all start days | | {far['cost']['rolled'] * 100:.1f} % | {far['cost']['one'] * 100:.1f} % |",
        "",
        f"So the agent buys one put, whose floor is fixed on the first day. It isn't cheap: over {LONG} days the median fall is barely smaller once the premium is paid. What you buy is the bound on the bad cases.",
        "",
        "## What we take from it",
        "- **Protect is for a period you worry about, not for ever.** Rolled for seven years, the put costs almost everything.",
        "- **It isn't a win in every crash.** When XLM had just risen fast, as in December 2024, the put cost as much as it saved.",
        "",
        "## Method",
        "- Every put and call lasts 5 days, from 08:00 UTC to 08:00 UTC, except the 70-day put. The venue also lists Fridays and month ends, so a real floor can stop a few days short of the date asked. Strikes are exactly 90 % and 105 % of the price; the venue rounds them to its grid.",
        "- Prices come from `quoter/src/ombrelle_quoter`: GARCH fitted on at most 1,000 daily closes before the trade, smile, risk premium, spread, empty inventory.",
        "- Settlement uses the 08:00 UTC price. The venue uses a 30-minute average of several sources.",
        "- The five calendars are the five possible roll days. They reinvest everything at each roll and ignore network fees and order size.",
        "",
        "```bash",
        "cd quoter && PYTHONPATH=src uv run python ../scripts/replay.py   # about 2 minutes; --fetch downloads the prices again",
        "```",
        "",
    ]
    return "\n".join(lines)


def main() -> None:
    if "--fetch" in sys.argv:
        fetch()
    data = json.loads(PRICES.read_text())
    rows = data["rows"]
    first = 365  # a year of closes before the first quote
    days = [i for i in range(first, len(rows) - TERM) if rows[i][1] and rows[i + TERM][1]]
    with ProcessPoolExecutor() as pool:
        quotes = list(pool.map(quote_day, [known_at(rows, i) for i in days], chunksize=20))

    trades = {}
    for i, (ask, bid, vol, _) in zip(days, quotes):
        spot, end = rows[i][1], rows[i + TERM][1] / rows[i][1]
        trades[i] = {"day": rows[i][0], "move": end - 1, "cost": ask / spot, "paid": max(FLOOR - end, 0.0), "income": bid / spot, "given_up": max(end - CAP, 0.0), "vol": vol}

    every = list(trades.values())
    protect = WAYS["Hold + put (Protect)"]
    ways = {k: summary(every, way) for k, way in WAYS.items()}
    by_day = {t["day"]: t for t in every}
    worst = by_day[ways["Hold XLM"]["worst_day"]]
    index = {r[0]: n for n, r in enumerate(rows)}
    crashes = []
    for day in CRASHES:
        d = index[day]
        cover = [trades[i] for i in range(d - TERM + 1, d + 1)]
        crashes.append({"day": day, "low": rows[d][3] / rows[d][1] - 1, "bare": mean(t["move"] for t in cover), "protected": mean(map(protect, cover)), "cost": mean(t["cost"] for t in cover), "trades": cover})
    result = {
        "source": data["source"], "from": every[0]["day"], "to": every[-1]["day"], "trades": len(every),
        "average": {k: mean(t[k] for t in every) for k in ("cost", "paid", "income", "given_up")},
        "worst": {"bare": worst["move"], "protected": protect(worst), "dearest": by_day[ways["Hold + put (Protect)"]["worst_day"]]["cost"]},
        "ways": ways, "crashes": crashes,
        "long": long_falls(lambda i: rows[i][1] if i < len(rows) else None, {i: (q[0] / rows[i][1], q[3] / rows[i][1]) for i, q in zip(days, quotes)}),
    }
    (ROOT / "docs/data/replay.json").write_text(json.dumps(result, indent=1) + "\n")
    (ROOT / "docs/replay.md").write_text(report(result))
    print(report(result))


if __name__ == "__main__":
    main()
