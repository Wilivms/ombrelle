// Keeper scheduling over simulated time, starting from the real clock.
// scripts/date-test.sh (and keeper/test/date-test.sh) run this under faketime
// for every day from today to 2027-01-29.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, listableExpiries, nextExpiry, strikeLadder, DEFAULT_LADDERS } from "../../shared/src/grid.ts";
import { DEFAULT_CONFIG, emptyState, Keeper } from "../src/core.ts";
import { FakeChain, FakePyth } from "./fake-chain.ts";

const NOW = Math.floor(Date.now() / 1000);
const quiet = () => {};

function setup(start = NOW, cfg = { ...DEFAULT_CONFIG, listBudgetPerTick: 1_000_000 }) {
  const chain = new FakeChain();
  chain.now = start;
  const logs: { level: string; msg: string }[] = [];
  const k = new Keeper(chain, new FakePyth(chain), cfg, emptyState(), (level, msg) => logs.push({ level, msg }));
  return { chain, k, logs };
}

async function run(chain: FakeChain, k: Keeper, from: number, to: number, step = 60) {
  for (let t = from; t <= to; t += step) {
    chain.now = t;
    await k.tick(t);
  }
}

test("clock is the faked date when FAKE_DAY is set", () => {
  if (process.env.FAKE_DAY) assert.equal(new Date(NOW * 1000).toISOString().slice(0, 10), process.env.FAKE_DAY);
});

test("lists the next 5 grid expiries with a strike ladder, idempotently", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const exps = listableExpiries(NOW).slice(0, 5);
  const xlm = strikeLadder(1_100_000n, DEFAULT_LADDERS.XLM).length;
  const btc = strikeLadder(440_000_000_000n, DEFAULT_LADDERS.BTC).length;
  assert.equal(chain.seriesList.length, exps.length * 2 * (xlm + btc));
  assert.deepEqual([...new Set(chain.seriesList.map((s) => s.expiry))].sort(), exps);
  const before = chain.seriesList.length;
  chain.now += 3600;
  await k.tick(chain.now);
  // an hour later nothing new unless a new day entered the window
  const expected = listableExpiries(chain.now).slice(0, 5).filter((t) => !exps.includes(t)).length * 2 * (xlm + btc);
  assert.equal(chain.seriesList.length, before + expected);
});

test("listing is budgeted per tick and resumes on the next tick", async () => {
  const { chain, k } = setup(NOW, { ...DEFAULT_CONFIG, listBudgetPerTick: 10 });
  await k.tick(NOW);
  assert.equal(chain.seriesList.length, 10);
  await k.tick(NOW + 60); // not an hour later: listing continues because the run was incomplete
  assert.equal(chain.seriesList.length, 20);
  const full = listableExpiries(NOW).slice(0, 5).length * 2 *
    (strikeLadder(1_100_000n, DEFAULT_LADDERS.XLM).length + strikeLadder(440_000_000_000n, DEFAULT_LADDERS.BTC).length);
  for (let i = 2; chain.seriesList.length < full && i < 100; i++) await k.tick(NOW + 60 * i);
  assert.equal(chain.seriesList.length, full);
});

test("full lifecycle for the next expiry: fixings in window, pyth at T, settle after delay, claim", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  const px = chain.addPosition(0, T);
  const pb = chain.addPosition(1, T);
  await run(chain, k, NOW + 60, T + 3600);
  const fx = chain.fixings.get(`0:${T}`)!;
  assert.ok(fx[0] >= T - 1800 && fx[0] < T - 1500, "first fixing at window open");
  assert.ok(fx.filter((x) => x <= T).length >= 6, "a fixing every 5 min inside the window");
  assert.ok(chain.pyth.get(`1:${T}`)! >= T && chain.pyth.get(`1:${T}`)! <= T + 120, "BTC Pyth submitted right after T, before finalize delay");
  assert.ok(!chain.pyth.has(`0:${T}`), "no Pyth for XLM");
  const st = chain.settled.get(`0:${T}`)!;
  assert.ok(st >= T + 120 && st <= T + 240, "settled right after finalize delay");
  assert.equal((await chain.position(px)).status, 1);
  assert.equal((await chain.position(pb)).status, 1);
  assert.ok(k.state.done[`0:${T}`] && k.state.done[`1:${T}`]);
  const after = chain.calls.length;
  await run(chain, k, T + 3700, T + 7200, 300);
  assert.equal(chain.calls.filter((c, i) => i >= after && !c.startsWith("list")).length, 0, "nothing more to do once done");
});

test("self-claiming custodians: positions left to claim_to for the grace period, then claimed", async () => {
  const CUST = "CCUSTODIAN";
  const { chain, k } = setup(NOW, { ...DEFAULT_CONFIG, listBudgetPerTick: 1_000_000, selfClaimAccounts: [CUST] });
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  const mine = chain.addPosition(0, T, CUST);
  const other = chain.addPosition(0, T);
  await run(chain, k, NOW + 60, T + 3600);
  assert.equal((await chain.position(other)).status, 1, "ordinary positions are claimed as usual");
  assert.equal((await chain.position(mine)).status, 0, "the custodian's position is left to claim_to");
  assert.ok(!k.state.done[`0:${T}`], "the expiry is not done while a position is open");
  await run(chain, k, T + DAY - 600, T + DAY + 600, 300);
  assert.equal((await chain.position(mine)).status, 1, "claimed with plain claim after the grace period");
  assert.ok(k.state.done[`0:${T}`]);
});

test("delayed settlement: keeps recording and retries, then settles", async () => {
  const { chain, k, logs } = setup();
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  chain.addPosition(0, T);
  chain.fixingUnavailableUntil = T + 3 * 3600;
  await run(chain, k, T - 1800, T + 4 * 3600);
  assert.ok(chain.settled.get(`0:${T}`)! >= T + 3 * 3600);
  assert.ok(chain.fixings.get(`0:${T}`)!.filter((x) => x > T + 2 * 3600).length >= 2, "late fixings continue");
  assert.ok(logs.some((l) => l.msg === "settlement delayed"));
});

test("expiries without positions are skipped and marked done", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  await run(chain, k, T - 1800, T + 600, 300);
  assert.equal(chain.fixings.size, 0);
  assert.ok(k.state.done[`0:${T}`]);
});

test("testnet reset is detected and alerted, nothing else runs", async () => {
  const { chain, k, logs } = setup();
  chain.isAlive = false;
  await k.tick(NOW);
  assert.equal(chain.seriesList.length, 0);
  assert.ok(logs.some((l) => l.level === "alert" && /reset/.test(l.msg)));
  assert.equal(k.healthy, false);
});

test("TTL extension runs daily", async () => {
  const { chain, k } = setup();
  await run(chain, k, NOW, NOW + 2 * DAY + 60, 3600);
  assert.equal(chain.ttlRuns.size, 3, "once at start, then every 24 h");
});

test("a failing step is logged, counted, and escalated after 5 failures", async () => {
  const { chain, k, logs } = setup();
  chain.spot = async () => {
    throw new Error("rpc down");
  };
  for (let i = 0; i < 5; i++) {
    k.state.lastListing = 0;
    await k.tick(NOW + i);
  }
  assert.equal(k.state.failures.listing, 5);
  assert.ok(logs.some((l) => l.level === "alert" && l.msg === "listing failed"));
  void quiet;
});

test("state: round-trips through the Postgres kv store (PGlite) with bigint strikes", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite, Kv } = await import("../../shared/src/db.ts");
  const { reviveState, emptyState } = await import("../src/core.ts");
  const kv = await Kv.open(await fromPglite(new PGlite({ parsers: { 20: (v: string) => Number(v) } })), "keeper");
  assert.deepEqual(reviveState(await kv.get("state")), emptyState(), "no state yet → empty");
  const s = emptyState();
  s.nextSeriesId = 42;
  s.series["7"] = { underlying: 0, kind: 1, strike: 1_100_000n, expiry: 1_798_012_800 } as any;
  s.settled["0:1798012800"] = true;
  await kv.set("state", s);
  await kv.set("state", { ...s, nextSeriesId: 43 }); // upsert
  const back = reviveState(await kv.get("state"));
  assert.equal(back.nextSeriesId, 43);
  assert.equal((back.series["7"] as any).strike, 1_100_000n);
  assert.deepEqual(back.settled, { "0:1798012800": true });
});
