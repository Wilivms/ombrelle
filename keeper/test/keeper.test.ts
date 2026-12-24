// Keeper scheduling over simulated time, starting from the real clock.
// scripts/date-test.sh (and keeper/test/date-test.sh) run this under faketime
// for every day from today to 2027-02-28.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, gridExpiries, isFriday, isLastFriday, listableExpiries, LONG_LADDERS, LONG_TENOR_SECS, nextExpiry, strikeLadder, DEFAULT_LADDERS } from "../../shared/src/grid.ts";
import { DEFAULT_CONFIG, emptyState, Keeper } from "../src/core.ts";
import { FakeChain, FakePyth } from "./fake-chain.ts";

// held at 5 days before the last listable expiry: in the last days of the run (to 2027-02-28) nothing new is
// listed, which the end-of-run test checks itself
const NOW = Math.min(Math.floor(Date.now() / 1000), DEFAULT_CONFIG.listUntil - 5 * DAY);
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
  if (process.env.FAKE_DAY) assert.equal(new Date().toISOString().slice(0, 10), process.env.FAKE_DAY); // the real (faked) clock, not the capped NOW
});

const XLM_SPOT7 = 1_100_000n, BTC_SPOT7 = 440_000_000_000n; // FakeChain spots, 7 dp
/** series keys the keeper should list at `now`: near expiries on the narrow ladder, far ones on the wide one */
function expectedGrid(now: number, cfg = DEFAULT_CONFIG) {
  const exps = gridExpiries(now, { dailies: cfg.listExpiries, weeklies: cfg.listWeeklies, until: cfg.listUntil });
  const keys = new Set<string>();
  for (const t of exps) {
    const L = t - now > LONG_TENOR_SECS ? LONG_LADDERS : DEFAULT_LADDERS;
    for (const [u, spot, ladder] of [[0, XLM_SPOT7, L.XLM], [1, BTC_SPOT7, L.BTC]] as const)
      for (const k of strikeLadder(spot, ladder)) for (const kind of [0, 1]) keys.add(`${u}:${kind}:${k}:${t}`);
  }
  return { exps, keys, count: keys.size };
}
const listedKeys = (chain: FakeChain) => new Set(chain.seriesList.map((s) => `${s.underlying}:${s.kind}:${s.strike}:${s.expiry}`));

test("end of the run: after the last listable expiry nothing new is listed; what is listed still settles", async () => {
  const last = Math.max(...gridExpiries(DEFAULT_CONFIG.listUntil - 6 * DAY, { dailies: 5, weeklies: 4, until: DEFAULT_CONFIG.listUntil }));
  const { chain, k } = setup(last - 2 * DAY);
  await k.tick(last - 2 * DAY);
  assert.ok(chain.calls.some((c) => c.startsWith("list")), "the last expiries are listed");
  assert.ok(Object.values(k.state.series).every((x) => x.expiry <= DEFAULT_CONFIG.listUntil), "nothing past listUntil");
  const listed = chain.calls.filter((c) => c.startsWith("list")).length;
  const pos = chain.addPosition(0, last); // an open position on the last expiry
  // the day after the last expiry: no new listing, and the last expiry settled
  await run(chain, k, last - 2 * DAY + 60, last + DAY);
  assert.equal(chain.calls.filter((c) => c.startsWith("list")).length, listed, "nothing listed after the end");
  assert.ok(chain.settled.has(`0:${last}`), "the last expiry settles");
  assert.equal((await chain.position(pos)).status, 1, "and is paid out");
});

test("lists the grid (next 5 days, next 4 Fridays, month-end Fridays) with strike ladders, idempotently", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const { exps, keys } = expectedGrid(NOW);
  assert.deepEqual(listedKeys(chain), keys);
  assert.deepEqual([...new Set(chain.seriesList.map((s) => s.expiry))].sort(), exps);
  chain.now += 3600;
  await k.tick(chain.now);
  // an hour later: what was listed stays; new expiries, or an expiry that came within 8 days (finer near ladder), add series
  const later = expectedGrid(chain.now);
  assert.deepEqual(listedKeys(chain), new Set([...keys, ...later.keys]));
  assert.equal(chain.seriesList.length, listedKeys(chain).size, "no duplicates");
});

test("long expiries: every listed one is 08:00 UTC, the far ones are Fridays, nothing settles after the run ends", () => {
  const exps = gridExpiries(NOW, { dailies: 5, weeklies: 4, until: DEFAULT_CONFIG.listUntil });
  const daily = listableExpiries(NOW).slice(0, 5).filter((t) => t <= DEFAULT_CONFIG.listUntil);
  for (const t of exps) {
    assert.equal(t % DAY, 8 * 3600);
    assert.ok(t <= DEFAULT_CONFIG.listUntil, "no expiry after the run end minus 2 days");
    if (!daily.includes(t)) assert.ok(isFriday(t), `${new Date(t * 1000).toISOString()} is a Friday`);
  }
  const fridays = exps.filter((t) => isFriday(t));
  // the next 4 Fridays that fit, plus each month's last Friday that fits
  const allFridays = listableExpiries(NOW, { horizon: 70 * DAY }).filter((t) => isFriday(t) && t <= DEFAULT_CONFIG.listUntil);
  for (const t of allFridays.slice(0, 4)) assert.ok(fridays.includes(t));
  for (const t of allFridays.filter(isLastFriday)) assert.ok(fridays.includes(t), `month-end ${new Date(t * 1000).toISOString()} listed`);
  // before the run's last month-end, the furthest listed expiry is the last month-end Friday that fits
  if (allFridays.length) assert.equal(Math.max(...exps), Math.max(...allFridays.filter(isLastFriday), ...exps.filter((t) => !isLastFriday(t))));
});

test("listing is budgeted per tick and resumes on the next tick", async () => {
  const { chain, k } = setup(NOW, { ...DEFAULT_CONFIG, listBudgetPerTick: 10 });
  await k.tick(NOW);
  assert.equal(chain.seriesList.length, 10);
  await k.tick(NOW + 60); // not an hour later: listing continues because the run was incomplete
  assert.equal(chain.seriesList.length, 20);
  const { count: full } = expectedGrid(NOW);
  for (let i = 2; chain.seriesList.length < full && i < 200; i++) await k.tick(NOW + 60 * i);
  assert.equal(chain.seriesList.length, full);
});

test("a Pyth that refuses (429) doesn't delay BTC: it settles on the recorded fixings and is paid at the usual time", async () => {
  const { chain, k } = setup();
  k.pyth.updateAt = async () => { throw new Error("pyth 429: rate limited"); };
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  const pb = chain.addPosition(1, T);
  await run(chain, k, NOW + 60, T + 3600);
  const st = chain.settled.get(`1:${T}`)!;
  assert.ok(st >= T + 120 && st <= T + 240, `settled right after the finalize delay, not when Pyth is given up (${st - T} s)`);
  assert.equal((await chain.position(pb)).status, 1);
  assert.ok(!chain.pyth.has(`1:${T}`));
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

// ------------------------------------------------------------ option tokens

test("option tokens: tokenised fills are redeemed for every holder after settlement, transfers included", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  chain.tokensOn = true;
  chain.addPosition(0, T, "GALICE", 7);
  chain.addPosition(0, T, "GBOB", 7);
  chain.transferLong(7, "GALICE", "GCAROL", 4n); // only the indexer knows Carol
  chain.indexerHolders = ["GCAROL"];
  await run(chain, k, NOW + 60, T + 3600);
  const redeemed = chain.calls.filter((c) => c.startsWith("redeem")).sort();
  assert.deepEqual(redeemed, ["redeem GALICE 7", "redeem GBOB 7", "redeem GCAROL 7", "redeem GMAKER 7"]);
  assert.deepEqual(await chain.tokenSupplies({ long: "L7", short: "S7" }), [0n, 0n]);
  assert.ok(k.state.done[`0:${T}`]);
  assert.ok(!chain.calls.some((c) => c.startsWith("claim")), "tokenised positions are never claimed");
});

test("option tokens: open positions migrate once, away from the fixing window; old ones keep the claim path", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const exps = listableExpiries(NOW);
  const near = exps[0];
  const far = exps[2];
  const a = chain.addPosition(0, far, "GALICE", 1);
  const b = chain.addPosition(0, far, "GBOB", 2);
  const c = chain.addPosition(0, near, "GDAVE", 3);
  // tokens not enabled yet: nothing migrates
  await run(chain, k, NOW + 60, NOW + 4000, 600);
  assert.ok(!chain.calls.some((x) => x.startsWith("tokenize")));
  chain.tokensOn = true;
  // jump to inside the near expiry's fixing window: only the far ones migrate
  chain.now = near - 1200;
  k.state.lastMigration = 0;
  await k.tick(chain.now);
  assert.equal((await chain.position(a)).status, 2);
  assert.equal((await chain.position(b)).status, 2);
  assert.equal((await chain.position(c)).status, 0, "no migration inside the fixing window");
  const n = chain.calls.filter((x) => x.startsWith("tokenize")).length;
  k.state.lastMigration = 0;
  await k.tick(chain.now + 60);
  assert.equal(chain.calls.filter((x) => x.startsWith("tokenize")).length, n, "each position once");
  // the near one settles through the old claim path
  await run(chain, k, near - 1140, near + 3600);
  assert.equal((await chain.position(c)).status, 1);
});

test("option tokens: a custodian gets the grace period; an unredeemable holder stops blocking after retention", async () => {
  const CUST = "CCUSTODIAN";
  const { chain, k } = setup(NOW, { ...DEFAULT_CONFIG, listBudgetPerTick: 1_000_000, selfClaimAccounts: [CUST] });
  await k.tick(NOW);
  const T = nextExpiry(NOW);
  chain.tokensOn = true;
  chain.addPosition(0, T, CUST, 5);
  chain.addPosition(0, T, "GNOTRUST", 6);
  chain.failingHolders.add("GNOTRUST");
  await run(chain, k, NOW + 60, T + 3600);
  assert.ok(!chain.calls.includes(`redeem ${CUST} 5`), "custodian left to redeem to its muxed addresses");
  assert.ok(!k.state.done[`0:${T}`]);
  await run(chain, k, T + DAY - 600, T + DAY + 1200, 300);
  assert.ok(chain.calls.includes(`redeem ${CUST} 5`), "redeemed for the custodian after the grace period");
  assert.ok(!k.state.done[`0:${T}`], "still open: one holder cannot be paid yet");
  chain.now = T + 61 * DAY;
  k.state.lastRedeem = {};
  await k.tick(chain.now);
  assert.ok(k.state.done[`0:${T}`], "given up after the retention period");
});

test("option tokens: TTL extension covers tokenised instruments", async () => {
  const { chain, k } = setup();
  await k.tick(NOW);
  const T = listableExpiries(NOW)[1];
  chain.tokensOn = true;
  chain.addPosition(0, T, "GALICE", 9);
  k.state.lastTtl = 0;
  await k.tick(NOW + 60);
  assert.deepEqual(chain.tokenTtl.flat(), [{ tag: "Put", values: [9] }]);
});

// ------------------------------------------------------------ on-demand listings (DECISIONS E21)
/** a day the grid doesn't have; the clock is held two weeks before the end so that there is one */
const EARLY = Math.min(NOW, DEFAULT_CONFIG.listUntil - 16 * DAY);
function offGridExpiry(now: number) {
  const g = new Set(gridExpiries(now, { dailies: DEFAULT_CONFIG.listExpiries, weeklies: DEFAULT_CONFIG.listWeeklies, until: DEFAULT_CONFIG.listUntil }));
  let t = Math.floor(now / DAY) * DAY + 8 * 3600 + 6 * DAY;
  while (g.has(t)) t += DAY;
  return t;
}

test("on demand: an expiry the keeper never listed is fixed, settled, paid and kept alive like the others", async () => {
  const { chain, k } = setup(EARLY);
  await k.tick(EARLY);
  const T = offGridExpiry(EARLY);
  for (const u of [0, 1]) await chain.listSeries(u, 1, u ? 420_000_000_000n : 1_000_000n, T); // the agent, not the keeper
  const [px, pb] = [chain.addPosition(0, T, "GUSER"), chain.addPosition(1, T, "GUSER")];
  await k.tick(EARLY + 60);
  assert.ok(k.expiries().some((e) => e.t === T && e.u === 0) && k.expiries().some((e) => e.t === T && e.u === 1), "picked up on the next tick");
  let extended: bigint[] = [];
  chain.extendMarketTtl = async (...a: any[]) => {
    extended = extended.concat(a[1]);
    return { hash: "h" };
  };
  await run(chain, k, EARLY + 120, T - 3600, 3600);
  assert.ok(extended.includes(px) && extended.includes(pb), "positions' TTLs extended daily");
  await run(chain, k, T - 3000, T + 1800);
  for (const u of [0, 1]) {
    assert.ok(chain.fixings.get(`${u}:${T}`)!.filter((x) => x <= T).length >= 6, "a fixing every 5 min in the window");
    assert.ok(chain.settled.get(`${u}:${T}`)! <= T + 240, "settled right after the finalize delay");
    assert.ok(k.state.done[`${u}:${T}`]);
  }
  assert.ok(chain.pyth.has(`1:${T}`));
  assert.deepEqual([(await chain.position(px)).status, (await chain.position(pb)).status], [1, 1], "both paid");
});

test("on demand: a series listed by the agent while the keeper lists its grid is not jumped over", async () => {
  const { chain, k } = setup(EARLY);
  const T = offGridExpiry(EARLY);
  const list = chain.listSeries.bind(chain);
  let mine = 0;
  chain.listSeries = async (u, kind, strike, expiry) => {
    if (chain.seriesList.length === 3) mine = (await list(0, 1, 1_000_000n, T)).id; // lands between two of the keeper's
    return list(u, kind, strike, expiry);
  };
  await k.tick(EARLY);
  await k.tick(EARLY + 60);
  assert.equal(mine, 4);
  assert.equal(k.state.series[mine]?.expiry, T);
  assert.equal(Object.keys(k.state.series).length, chain.seriesList.length);
  // a state saved by the keeper before this fix, with a hole: found again at the next start
  delete k.state.series[mine];
  const again = new Keeper(chain, new FakePyth(chain), k.cfg, k.state, quiet);
  await again.tick(EARLY + 120);
  assert.equal(again.state.series[mine]?.expiry, T);
});
