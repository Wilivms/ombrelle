"""docs/replay.md: the published numbers come from the quoter's code, and never from the future."""

import importlib.util
import json
from pathlib import Path

import numpy as np
import pytest

from ombrelle_quoter import garch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("replay", ROOT / "scripts/replay.py")
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)
ROWS = json.loads(replay.PRICES.read_text())["rows"]


def test_the_fast_filter_is_the_quoters_filter():
    r = garch.log_returns([x[2] for x in ROWS[:300]])
    np.testing.assert_allclose(replay.fast_filter(r, 1e-4, 0.1, 0.8, 2e-3), garch._filter(r, 1e-4, 0.1, 0.8, 2e-3), rtol=1e-9)


def test_a_published_price_is_what_the_live_quoter_code_asks():
    # 2020-03-08: early in the data, so the quoter's own (slow) filter is quick enough
    trade = json.loads((ROOT / "docs/data/replay.json").read_text())["crashes"][0]["trades"][0]
    i = next(n for n, x in enumerate(ROWS) if x[0] == trade["day"])
    ask, bid, *_ = replay.premiums(*replay.known_at(ROWS, i))
    assert ask / ROWS[i][1] == pytest.approx(trade["cost"], rel=1e-3)
    assert bid / ROWS[i][1] == pytest.approx(trade["income"], rel=1e-3)


def test_a_price_ignores_everything_after_the_purchase():
    later = [x if n <= 700 else [x[0], 9.0, 9.0, 9.0] for n, x in enumerate(ROWS)]
    today = [ROWS[700][0], ROWS[700][1], 9.0, 9.0]  # that day's own close isn't known at 08:00 either
    assert replay.known_at(later[:700] + [today] + later[701:], 700) == replay.known_at(ROWS, 700)


def test_rolled_puts_lose_the_floor_and_one_put_keeps_it():
    # XLM loses 5 % every 5 days: no 5-day put ever pays, the 70-day one does
    price = {i: 0.95 ** (i // replay.TERM) for i in range(replay.LONG + 1)}
    asks = {i: (0.01, 0.05) for i in range(0, replay.LONG, replay.TERM)}
    r = replay.long_falls(price.get, asks)
    assert (r["windows"], r["falls"], r["held"]) == (1, 1, 0)
    assert r["median"]["one"] == pytest.approx(-0.10 - 0.05)
    assert r["median"]["rolled"] < r["median"]["bare"] < -0.5
