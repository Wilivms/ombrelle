// Calibration report: Black-76 and implied vol, payoffs, candles, realised vol,
// and the report's aggregates on a fixture. The clock comes from FAKE_DAY in
// the date tests, so the windows are checked for every day through 2027-02-28.
import assert from "node:assert/strict";
import { test } from "node:test";
import { b76, compact, computeCalibration, gatherCalibration, impliedVol, instrumentValue, mergeCandles, ncdf, payoff, realisedVol, spotAt, tenorBucket, YEAR, type CalInputs, type Candle } from "../src/calibration.ts";

const NOW = Math.floor(Date.parse(`${process.env.FAKE_DAY ?? new Date().toISOString().slice(0, 10)}T12:00:00Z`) / 1000);
const close = (a: number, b: number, eps: number) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("ncdf and Black-76: symmetry, put-call parity, bounds", () => {
  close(ncdf(0), 0.5, 1e-7);
  close(ncdf(1.96), 0.975, 1e-4);
  close(ncdf(-1.5) + ncdf(1.5), 1, 1e-7);
  for (const [F, K, T, v] of [[0.12, 0.11, 2 / 365, 0.8], [45000, 44000, 1 / 365, 0.6], [0.1, 0.13, 30 / 365, 1.2]]) {
    const c = b76("call", F, K, T, v);
    const p = b76("put", F, K, T, v);
    close(c - p, F - K, 1e-9 * Math.max(1, F));
    assert.ok(c >= Math.max(0, F - K) - 1e-12 && c <= F);
    assert.ok(p >= Math.max(0, K - F) - 1e-12 && p <= K);
  }
});

test("implied vol round-trips for every instrument, and refuses premiums outside the range", () => {
  const S = 0.115;
  const T = 1.5 / 365;
  const cases = [
    { type: "Put" as const, strikes: [0.11] },
    { type: "CoveredCall" as const, strikes: [0.12] },
    { type: "CallSpread" as const, strikes: [0.115, 0.125] },
    { type: "PutSpread" as const, strikes: [0.105, 0.115] },
  ];
  for (const i of cases) {
    for (const vol of [0.3, 0.8, 1.5]) {
      const prem = instrumentValue(i, S, T, vol);
      const iv = impliedVol(i, S, T, prem);
      assert.ok(iv.vol !== null, `${i.type} ${vol}`);
      close(iv.vol!, vol, 1e-4);
    }
  }
  assert.equal(impliedVol(cases[0], S, T, 0).vol, null);
  assert.match(impliedVol(cases[0], S, T, 0.5).note!, /500 %/);
  assert.equal(impliedVol(cases[0], S, 0, 0.001).vol, null);
});

test("payoffs at settlement", () => {
  close(payoff({ type: "Put", strikes: [0.11] }, 0.1), 0.01, 1e-12);
  assert.equal(payoff({ type: "Put", strikes: [0.11] }, 0.12), 0);
  close(payoff({ type: "CoveredCall", strikes: [0.12] }, 0.13), 0.01, 1e-12);
  close(payoff({ type: "CallSpread", strikes: [0.115, 0.125] }, 0.2), 0.01, 1e-12);
  close(payoff({ type: "PutSpread", strikes: [0.105, 0.115] }, 0.11), 0.005, 1e-12);
  close(payoff({ type: "PutSpread", strikes: [0.105, 0.115] }, 0.05), 0.01, 1e-12);
});

test("candles: spot lookup, merge, realised vol of a known path", () => {
  const t0 = NOW - 2 * 86_400;
  // alternating ±1 % every 15 min: per-step log return ln(1.01) or ln(1/1.01)
  const cs: Candle[] = [];
  let px = 100;
  for (let k = 0; k <= 192; k++) {
    cs.push({ t: t0 + k * 900, c: px });
    px = k % 2 ? px / 1.01 : px * 1.01;
  }
  assert.equal(spotAt(cs, t0 - 1), null);
  assert.equal(spotAt(cs, t0 + 950), cs[1].c);
  assert.equal(spotAt(cs, cs.at(-1)!.t + 7200), null, "too far after the last candle");
  const rv = realisedVol(cs, t0, t0 + 192 * 900);
  const expected = Math.log(1.01) * Math.sqrt(YEAR / 900);
  close(rv.vol!, expected, 1e-9);
  assert.equal(rv.n, 192);
  assert.equal(realisedVol(cs, t0, t0 + 3 * 900).vol, null, "too few returns");
  const holed = cs.filter((_, k) => k < 50 || k > 60);
  assert.equal(realisedVol(holed, t0, t0 + 192 * 900).vol, null, "a hole over 1 h is not interpolated");
  const merged = mergeCandles(cs.slice(0, 100), [{ t: cs[50].t, c: 1 }, { t: cs.at(-1)!.t + 900, c: 2 }]);
  assert.equal(merged.length, 101); // 100 + one new close (the other overlaps)
  assert.equal(merged[50].c, 1, "newer values win");
  assert.equal(tenorBucket(0.5), "≤1d");
  assert.equal(tenorBucket(1), "≤1d");
  assert.equal(tenorBucket(2), "1–3d");
  assert.equal(tenorBucket(30), ">7d");
});

test("report: maker P&L signs, settled-only comparison, RFQ hit rates and spreads", () => {
  const expiry = NOW - 3600;
  const opened = expiry - 86_400;
  const cs: Candle[] = [];
  for (let t = opened - 3600; t <= NOW; t += 900) cs.push({ t, c: 0.115 * (1 + 0.002 * Math.sin(t / 5000)) });
  const pos = (id: number, over: any) => ({
    id: String(id), instrument: "Put", legs: [{ strike: "0.1100000" }], asset: "XLM", expiry, size: "100.0000000", premium: "0.0500000",
    maker: "GREF", taker_side: "buy", opened_at: new Date(opened * 1000).toISOString(), open_tx: `tx${id}`, test: false, ...over,
  });
  const inputs: CalInputs = {
    now: NOW,
    positions: [
      pos(1, {}), // maker sold a put that expired worthless: + premium
      pos(2, { legs: [{ strike: "0.1200000" }], premium: "0.2000000" }), // ITM: payout (0.12 − 0.115) × 100 = 0.5
      pos(3, { taker_side: "sell", maker: "GMIS" }), // maker bought: − premium
      pos(4, { expiry: NOW + 86_400 }), // open
      pos(5, { test: true }), // TEST MODE: ignored
    ],
    settlements: [{ asset: "XLM", expiry, price: "0.1150000" }],
    makers: [{ id: "reference", name: "Ref", address: "GREF" }, { id: "mistral", name: "Mistral", address: "GMIS" }],
    candles: { XLM: cs, BTC: [] },
    rfqs: [
      { source: "gateway", ts: NOW, winner: "mistral", quotes: [{ maker: "mistral", premium: 1 }, { maker: "reference", premium: 1.2 }] },
      { source: "agent", ts: NOW, winner: "reference", quotes: [{ maker: "reference", premium: 2 }, { maker: "mistral", premium: 3 }] },
      { source: "agent", ts: NOW, winner: "mistral", quotes: [{ maker: "mistral", premium: 1 }] },
    ],
    svi: { asof: NOW, slices: [{ expiry: NOW + 86_400, atm_vol: 0.6, fit: { n: 20, rmse_vol: 0.01, max_abs_vol: 0.03, k_range: [-0.2, 0.2] } }] },
    hedge: { maker: "reference", deposits_net: 1000, free: 950, open_equity: 55, open_positions: 1, asof: NOW },
  };
  const c = computeCalibration(inputs);
  assert.equal(c.fills.length, 4, "test mode excluded");
  const f = (id: number) => c.fills.find((x) => x.position === id)!;
  close(f(1).maker_pnl_usdc!, 0.05, 1e-9);
  close(f(2).payout_usdc!, 0.5, 1e-9);
  close(f(2).maker_pnl_usdc!, 0.2 - 0.5, 1e-9);
  close(f(3).maker_pnl_usdc!, -0.05, 1e-9);
  assert.equal(f(4).maker_pnl_usdc, null);
  assert.ok(f(1).implied_vol! > 0 && f(1).realised_vol! > 0);
  const ref = c.makers.find((m) => m.maker === "reference")!;
  close(ref.options_pnl_usdc!, 0.05 + 0.2 - 0.5, 1e-9);
  close(ref.hedge_pnl_usdc!, 5, 1e-9);
  close(ref.total_pnl_usdc!, 0.05 + 0.2 - 0.5 + 5, 1e-9);
  assert.equal(ref.open, 1);
  const v = c.vol.find((x) => x.asset === "XLM" && x.tenor === "≤1d")!;
  assert.equal(v.fills, 3);
  assert.equal(v.settled_with_both, 2, "fill 2 was sold below intrinsic: no implied vol");
  assert.match(f(2).iv_note!, /zero-vol/);
  close(v.mean_iv_minus_rv!, v.settled_implied_vol! - v.settled_realised_vol!, 1e-3);
  const hit = (id: string) => c.rfq.makers.find((m) => m.maker === id)!;
  assert.equal(c.rfq.rfqs, 3);
  assert.equal(c.rfq.with_competition, 2);
  assert.equal(hit("mistral").hit_rate, 0.6667);
  assert.equal(hit("reference").hit_rate, 0.5);
  assert.equal(hit("reference").median_gap_to_best, 0.1); // (1.2−1)/1 = 0.2 and 0 → median 0.1
  assert.equal(c.rfq.spread_between_makers.median, 0.35); // 0.2 and 0.5
  assert.equal(c.svi!.mean_rmse_vol_pts, 1);
  const k = compact(c);
  assert.equal(k.svi_rmse_vol_pts, 1);
  assert.deepEqual(k.caveats.slice(0, 3), ["Few days of data", "Testnet", "Our own makers"]);
  assert.ok(JSON.stringify(k).length < 4000);
});

test("calibration's competition stats use our makers' quotes only: a self-registered maker can't move them", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: any) => {
    const url = String(u);
    const body = url.includes("/makers")
      ? { makers: [{ id: "reference", name: "Reference", address: "GA", self_registered: false }, { id: "open-gbpksdkof", name: "x (self-registered)", address: "GB", self_registered: true }] }
      : url.includes("/positions") ? { positions: [] } : url.includes("/settlements") ? { settlements: [] } : null;
    if (!body) throw new Error("offline");
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const i = await gatherCalibration({
      indexer: "http://indexer",
      gatewayRfqs: async () => [{ ts: NOW, winner: "open-gbpksdkof", quotes: [{ maker: "reference", premium: "2" }, { maker: "open-gbpksdkof", premium: "0.0000001" }] }] as any,
      candleCache: { get: async () => ({ XLM: [], BTC: [] }), set: async () => {} },
    } as any);
    assert.deepEqual(i.makers.map((m: any) => m.id), ["reference"]);
    assert.deepEqual(i.rfqs[0].quotes, [{ maker: "reference", premium: 2 }]);
  } finally {
    globalThis.fetch = real;
  }
});
