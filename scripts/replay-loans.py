"""Replay the loan guard on real XLM prices, every 5 minutes since 2018, priced by the quoter's own code.

    cd quoter && PYTHONPATH=src uv run python ../scripts/replay-loans.py            # recompute docs/replay-loans.md
    cd quoter && PYTHONPATH=src uv run python ../scripts/replay-loans.py --explore  # the settings we compared, printed only

Prices are downloaded once (Binance public data, about 900 pages) into .cache/, which git ignores: 900,000 rows.

A loan is opened every day at 08:00 UTC: XLM posted, USDC borrowed on Blend's factors. One copy is left alone. The other
buys the put that covers it, and the guard does what agent/src/guard.ts does: when the loan's health falls to TRIGGER, it
sells just enough of the put to a maker to bring it back to TARGET, and repays; at expiry the payout repays the rest.
Nothing after a moment is used to decide or to price at that moment.
"""

from __future__ import annotations

import bisect
import json
import sys
import time
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

from ombrelle_quoter import garch
from ombrelle_quoter.engine import Book, Engine, Series, validate
from ombrelle_quoter.vol import XlmSurface

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache/xlm-5m.json"
DAY = 86_400
STEP = 300  # Reflector, which Blend's pools read, publishes one price every 5 minutes
CF, LF = 0.75, 0.95  # Blend Fixed v2.1: XLM as collateral, USDC as debt (docs/blend-xlm.md)
BORROW_RATE = 0.10  # a year, on the debt
HISTORY = 1000
TRIGGER, TARGET, BUFFER, SIZE = 1.01, 1.03, 0.10, 1.5  # shared/src/loanguard.ts: GUARD
STARTS = {1.2: 17, 1.35: 26, 1.5: 33}  # health at the start, and how far XLM can fall (%) before liquidation


def fetch() -> list[list[float]]:
    span = 1000 * STEP * 1000

    def page(start: int) -> list:
        url = f"https://data-api.binance.vision/api/v3/klines?symbol=XLMUSDT&interval=5m&startTime={start}&endTime={start + span - 1}&limit=1000"
        for n in range(8):
            try:
                return [[r[0] // 1000 + STEP, float(r[4])] for r in json.load(urllib.request.urlopen(url, timeout=30))]
            except OSError:
                time.sleep(2**n)
        raise SystemExit(f"no answer for {start}")

    first = int(datetime(2018, 5, 31, tzinfo=UTC).timestamp() * 1000)
    with ThreadPoolExecutor(8) as pool:
        return [r for p in pool.map(page, range(first, int(time.time() * 1000), span)) for r in p]


def load() -> tuple[np.ndarray, np.ndarray]:
    if not CACHE.exists():
        CACHE.parent.mkdir(exist_ok=True)
        CACHE.write_text(json.dumps(fetch()))
    rows = np.array(json.loads(CACHE.read_text()))
    return rows[:, 0].astype(int), rows[:, 1]


def fast_filter(r, omega, alpha, beta, v0):
    return lfilter([1.0], [1.0, -beta], np.concatenate([[v0], omega + alpha * r * r]))


def fit(closes: np.ndarray):
    garch._filter = fast_filter
    return garch.fit(garch.log_returns(list(closes[-HISTORY:])))


class Market:
    """Real prices, and what the reference quoter would have asked or bid, with the closes known that day."""

    def __init__(self, ts: np.ndarray, px: np.ndarray):
        self.ts, self.px = ts, px
        days = ts // DAY
        last = np.append(np.flatnonzero(np.diff(days)), len(ts) - 1)
        self.close_day, self.closes = days[last], px[last]
        self.fits: dict[int, object] = {}

    def at(self, t: int) -> int:
        return bisect.bisect_left(self.ts, t)

    def known(self, day: int) -> np.ndarray:
        return self.closes[: bisect.bisect_left(self.close_day, day)]

    def quote(self, strike: float, expiry: int, now: int, spot: float):
        surface = XlmSurface(garch=self.fits[now // DAY])
        engine = Engine(lambda _a, k, f, e, n: surface.vol(k, f, (e - n) / (365 * DAY)))
        return engine.price(validate("Put", [Series(1, "XLM", "put", strike, expiry)]), spot, now, Book())


def run(m: Market, t0: int, h0: float, days: int, trigger: float, target: float, buffer: float, mult: float = 1.0, haircut: float = 1.0) -> dict | None:
    """One start day: the loan left alone, and the same loan with the put and the guard. Amounts are per XLM posted."""
    i, end = m.at(t0), t0 + days * DAY
    j = m.at(end)
    if i >= len(m.ts) or j >= len(m.ts) or m.ts[i] - t0 > STEP or m.ts[j] - end > STEP or j - i < 0.98 * days * DAY / STEP:
        return None  # a hole in the data
    p, t = m.px[i : j + 1], m.ts[i : j + 1]
    s0 = p[0]
    grow = 1 + BORROW_RATE * (t - t0) / (365 * DAY)
    debt = CF * LF * s0 / h0
    health = lambda k, d: CF * LF * p[k] / (d * grow[k])
    bare = CF * LF * p / (debt * grow)
    out = {"t": t0, "bare": bool((bare < 1).any()), "min": float(bare.min())}
    strike = debt / (CF * LF) * (1 + buffer)
    size = mult * debt / LF / strike
    ask = m.quote(strike, end, t0, s0).ask * size
    out["cost"] = ask / debt
    # the same money used on day one to repay part of the debt instead, and the reserve that would have had to be kept aside
    out["prepaid"] = bool((bare < 1 - out["cost"]).any())
    out["reserve"] = max(0.0, 1 - out["min"])
    left, owed, k, sales, lost = size, debt, 0, 0, False
    while True:
        hit = np.flatnonzero(CF * LF * p[k:-1] / (owed * grow[k:-1]) <= trigger)
        if not len(hit) or left <= 1e-9 * size:
            break
        k += int(hit[0])
        bid = (m.quote(strike, end, int(t[k]), p[k]).bid or 0.0) * haircut
        if bid <= 0:
            k += 1
            if k >= len(p) - 1:
                break
            continue
        need = owed - CF * LF * p[k] / (target * grow[k])
        n = min(left, need / bid)
        owed -= n * bid
        left -= n
        sales += 1
        if health(k, owed) < 1:
            lost = True
            break
        k += 1
        if k >= len(p) - 1:
            break
    if not lost and (CF * LF * p[:-1][k:] / (owed * grow[:-1][k:]) < 1).any():
        lost = True
    paid = left * max(strike - p[-1], 0.0)
    if not lost and health(-1, max(owed - paid, 1e-12)) < 1:
        lost = True
    out |= {"lost": lost, "sales": sales, "early": 1 - left / size, "settled": paid > 0}
    return out


def chunk(args):
    m, starts, settings = args
    return [[r for t in starts if (r := run(m, t, *s))] for s in settings]


def simulate(settings: list[tuple]) -> list[list[dict]]:
    ts, px = load()
    m = Market(ts, px)
    days = [d for d in range(int(ts[0]) // DAY + 366, int(ts[-1]) // DAY + 1)]
    with ProcessPoolExecutor() as pool:
        m.fits = dict(zip(days, pool.map(fit, [m.known(d) for d in days], chunksize=20)))
        starts = [d * DAY + 8 * 3600 for d in days]
        parts = list(pool.map(chunk, [(m, starts[n::4], settings) for n in range(4)]))
    return [sorted((r for part in parts for r in part[k]), key=lambda r: r["t"]) for k in range(len(settings))]


def tell(rs: list[dict]) -> dict:
    bare = [r for r in rs if r["bare"]]
    return {
        "loans": len(rs), "liquidated_alone": len(bare), "liquidated_guarded": sum(r["lost"] for r in rs),
        "cost": float(np.median([r["cost"] for r in rs])), "cost_mean": float(np.mean([r["cost"] for r in rs])),
        "acted": sum(r["sales"] > 0 for r in rs), "early": float(np.mean([r["early"] for r in rs if r["sales"]] or [0])),
        "prepaid": sum(r["prepaid"] for r in rs),
        "failures": [datetime.fromtimestamp(r["t"], UTC).strftime("%Y-%m-%d") for r in rs if r["lost"]],
        "last": datetime.fromtimestamp(rs[-1]["t"], UTC).strftime("%Y-%m-%d"), "first": datetime.fromtimestamp(rs[0]["t"], UTC).strftime("%Y-%m-%d"),
    }


def explore() -> None:
    grid = [(h, 14, tr, ta, b, x) for h in (1.2, 1.35) for tr, ta in ((1.005, 1.015), (1.01, 1.03), (1.03, 1.06)) for b in (0.0, 0.05, 0.1, 0.15, 0.2) for x in (1.0, 1.25, 1.5)]
    for s, rs in zip(grid, simulate(grid)):
        r = tell(rs)
        print(s, r["loans"], "alone", r["liquidated_alone"], "guarded", r["liquidated_guarded"], "prepaid", r["prepaid"], f"cost {r['cost']:.2%} mean {r['cost_mean']:.2%} acted {r['acted']} early {r['early']:.2f}", flush=True)


def halves(rs: list[dict]) -> list[tuple[int, int]]:
    mid = rs[len(rs) // 2]["t"]
    return [(sum(r["bare"] for r in part), sum(r["lost"] for r in part)) for part in ([r for r in rs if r["t"] < mid], [r for r in rs if r["t"] >= mid])]


def report(res: dict) -> str:
    rows = res["rows"]
    main = next(r for r in rows if r["fall"] == 26 and r["days"] == 14)
    saved = lambda r, k="liquidated_guarded": f"{(1 - r[k] / r['liquidated_alone']) * 100:.0f} %"
    lines = [
        "# Replay: would the put have saved the loan?",
        "",
        f"Generated by `scripts/replay-loans.py` from real XLM prices, one every 5 minutes (Binance), {res['first']} to {res['last']}. One loan opened every day, posted in XLM, borrowed in USDC on Blend's factors.",
        "",
        f"**A loan that XLM had to fall 26 % to liquidate, covered for 14 days: {main['liquidated_alone']} of {main['loans']:,} were liquidated alone, {main['liquidated_guarded']} with the put and the guard.** The put cost {main['cost'] * 100:.1f} % of the debt (median). "
        f"Repaying the debt by that same amount on day one would have left {main['prepaid']} liquidated.",
        "",
        "No XLM option traded in those years: the premiums and the buy-back prices are what our own reference quoter would have quoted then. The XLM prices are real.",
        "",
        "| XLM can fall | Covered for | Loans | Liquidated alone | With the guard | Avoided | Put, % of debt | Same money repaid on day one |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|",
        *[f"| {r['fall']} % | {r['days']} days | {r['loans']:,} | {r['liquidated_alone']} | **{r['liquidated_guarded']}** | {saved(r)} | {r['cost'] * 100:.1f} | {r['prepaid']} |" for r in rows],
        "",
        "## Why not simply keep a reserve?",
        f"A bot can also repay from money the borrower set aside. In the 26 %, 14-day case, a reserve that leaves as few loans liquidated has to be **{main['reserve'] * 100:.0f} % of the debt**, locked all along. The put costs {main['cost'] * 100:.1f} %, spent for good. The reserve comes back if nothing happens; the put doesn't. Who can lock that much doesn't need us.",
        "",
        "## How the guard works",
        f"- **The put:** struck {BUFFER * 100:.0f} % above the liquidation price, on {SIZE} times what a payout at expiry needs. The margin is what makes selling early enough.",
        f"- **Before expiry:** when the loan's health falls to {TRIGGER}, the agent sells the smallest part of the put that brings it back to {TARGET}, and repays with it. Selling late and little keeps the most cover for the rest of the fall.",
        "- **At expiry:** what is left pays out and repays.",
        "",
        "We compared 45 settings on two kinds of loan (`--explore`). With the plain cover (struck at the liquidation price, exact size, sold at the first alert) the guard saved about four loans in ten.",
        "",
        "## What could make it worse than this",
        f"- **Makers paying less.** With buy-backs 10 % under our quoter's bid, {main['haircut']} loans are liquidated instead of {main['liquidated_guarded']}.",
        f"- **Settings chosen on the same prices.** First half of the period: {main['halves'][0][0]} alone, {main['halves'][0][1]} guarded. Second half: {main['halves'][1][0]} and {main['halves'][1][1]}.",
        "- **An agent that is late.** The replay lets it act within the same 5-minute price as the liquidator. On Blend a liquidation is an auction that starts at nothing and takes about 17 minutes to reach the full lot, and a repayment that makes the loan healthy closes it if nobody filled it yet. An agent down for longer than that saves nothing.",
        "- **A maker that stops buying.** The buyer pays from its own vault and nothing forces it to quote.",
        "- **USDC away from 1 dollar** isn't in the replay.",
        "",
        "```bash",
        "cd quoter && PYTHONPATH=src uv run python ../scripts/replay-loans.py   # downloads 900,000 prices the first time",
        "```",
        "",
    ]
    return "\n".join(lines)


def main() -> None:
    settings = [(h, d, TRIGGER, TARGET, BUFFER, SIZE) for h in STARTS for d in (14, 30)]
    runs = simulate([*settings, *[(*s, 0.9) for s in settings]])
    rows = []
    for s, rs, cut in zip(settings, runs, runs[len(settings) :]):
        r = tell(rs)
        need = sorted((x["reserve"] for x in rs), reverse=True)
        rows.append({"fall": STARTS[s[0]], "days": s[1], **r, "reserve": need[r["liquidated_guarded"]], "haircut": sum(x["lost"] for x in cut), "halves": halves(rs)})
    res = {"source": "Binance XLMUSDT, 5m closes", "first": rows[0]["first"], "last": rows[0]["last"],
           "guard": {"trigger": TRIGGER, "target": TARGET, "strike_over_liquidation": BUFFER, "size": SIZE}, "factors": {"xlm": CF, "usdc": LF}, "rows": rows}
    (ROOT / "docs/data/replay-loans.json").write_text(json.dumps(res, indent=1) + "\n")
    (ROOT / "docs/replay-loans.md").write_text(report(res))
    print(report(res))


if __name__ == "__main__":
    explore() if "--explore" in sys.argv else main()
