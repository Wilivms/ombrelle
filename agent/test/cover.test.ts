// Cover after option tokens were enabled: tokenised positions still protect the
// account, but only as far as it still holds the token (rows newest first, as the indexer returns them).
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldPositions } from "../src/chainio.ts";
const coverFromIndexer = (a: string, open: any[], tokenized: any[], tokens: any[]) =>
  heldPositions([...open, ...tokenized].sort((x, y) => String(y.opened_at).localeCompare(String(x.opened_at))), tokens, a);

const A = "CACCOUNT";
const pos = (id: number, status: string, side: "buy" | "sell", size: number, series: number, opened: string, extra: any = {}) => ({
  id, status, instrument: side === "buy" ? "Put" : "CoveredCall", legs: [{ id: series, strike: "0.11" }], asset: "XLM",
  expiry: 1798272000, size: size.toFixed(7), taker: A, taker_side: side, open_tx: `tx${id}`, opened_at: opened, ...extra,
});
const tok = (key: string, long: number, short: number) => ({ instrument_key: key, balance: { long: long.toFixed(7), short: short.toFixed(7) } });

test("open positions count in full; tokenised ones up to the held LONG/SHORT balance", () => {
  const open = [pos(1, "open", "buy", 1500, 10, "2026-12-22T14:00:00Z")];
  const tokenized = [
    pos(2, "tokenized", "buy", 1250, 10, "2026-12-22T14:01:00Z"), // same series as a migrated put
    pos(3, "tokenized", "sell", 1000, 11, "2026-12-22T14:02:00Z"), // covered call: SHORT
    pos(4, "tokenized", "buy", 500, 12, "2026-12-22T14:03:00Z", { taker: "COTHER" }), // someone else's
  ];
  const held = [tok("Put:10", 1250, 0), tok("CoveredCall:11", 0, 1000), tok("Put:12", 500, 0)];
  const c = coverFromIndexer(A, open, tokenized, held);
  assert.deepEqual(c.map((x) => [Number(x.id), x.size]).sort((a, b) => a[0] - b[0]), [[1, 1500], [2, 1250], [3, 1000]]);
  assert.equal(c.find((x) => Number(x.id) === 3)!.takerSide, "sell");
});

test("tokens sold or transferred away no longer count; partial balance goes to the newest position", () => {
  const tokenized = [pos(5, "tokenized", "buy", 1000, 20, "2026-12-21T08:00:00Z"), pos(6, "tokenized", "buy", 1000, 20, "2026-12-22T08:00:00Z")];
  assert.deepEqual(coverFromIndexer(A, [], tokenized, [tok("Put:20", 1300, 0)]).map((x) => [x.id, x.size]), [[6, 1000], [5, 300]]);
  assert.deepEqual(coverFromIndexer(A, [], tokenized, []), []);
});

test("spreads: the token key joins legs like the indexer (CallSpread:1:2)", () => {
  const p = { ...pos(7, "tokenized", "buy", 10, 1, "2026-12-22T09:00:00Z"), instrument: "CallSpread", legs: [{ id: 1, strike: "0.1" }, { id: 2, strike: "0.12" }] };
  assert.deepEqual(coverFromIndexer(A, [], [p], [tok("CallSpread:1:2", 10, 0)]).map((x) => x.size), [10]);
});
