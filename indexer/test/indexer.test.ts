// Indexer: decode -> idempotent store -> API shapes, from synthetic XDR events
// built exactly like the contracts emit them. Every store test runs twice:
// SQLite (local dev) and Postgres (PGlite, the same engine Aiven runs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, nativeToScVal, xdr, StrKey } from "@stellar/stellar-sdk";
import { decode, type RawEvent } from "../src/decode.ts";
import { PgStore, SqliteStore, type Store } from "../src/store.ts";
import { PGlite } from "@electric-sql/pglite";
import { fromPglite } from "../../shared/src/db.ts";
import { dec, handle, type Ctx } from "../src/api.ts";
import { cursorLedger } from "../src/ingest.ts";
import { muxedStrkey } from "../../shared/src/muxed.ts";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const EXP = Math.floor(NOW / DAY) * DAY + DAY + 8 * 3600;
const TEST_EXP = NOW - 600;
const MARKET = StrKey.encodeContract(Buffer.alloc(32, 1));
const GUARD = StrKey.encodeContract(Buffer.alloc(32, 2));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 3));
const XLM = StrKey.encodeContract(Buffer.alloc(32, 4));
const MAKER = Keypair.random().publicKey();
const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: "i128" });
const addr = (a: string) => nativeToScVal(a, { type: "address" });
const bool = (b: boolean) => xdr.ScVal.scvBool(b);
const vec = (xs: xdr.ScVal[]) => xdr.ScVal.scvVec(xs);
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );
const sv = (source: number, price: bigint, ts: number) => map({ source: u32(source), price: i128(price), ts: u64(ts) });

let seq = 0;
function ev(contract: string, topics: xdr.ScVal[], value: xdr.ScVal): RawEvent {
  seq++;
  return {
    id: `${String(seq).padStart(19, "0")}-0000000001`,
    ledger: 1000 + seq,
    closedAt: new Date((NOW - 3600 + seq) * 1000).toISOString(),
    txHash: seq.toString(16).padStart(64, "0"),
    contractId: contract,
    topics,
    value,
  };
}

const series = (id: number, u: number, kind: number, strike: bigint, expiry: number, t = false) =>
  ev(MARKET, [sym("series"), u32(id)], map({ underlying: u32(u), kind: u32(kind), strike: i128(strike), expiry: u64(expiry), test: bool(t) }));
const fill = (pos: number, taker: string, instrument: xdr.ScVal, side: number, size: bigint, premium: bigint, token: string, collateral: bigint) =>
  ev(
    MARKET,
    [sym("fill"), u64(pos), addr(MAKER), addr(taker)],
    map({ instrument, side: u32(side), size: i128(size), premium: i128(premium), collateral_token: addr(token), collateral: i128(collateral), nonce: u64(pos * 7) }),
  );
const S = 10_000_000n;

const EVENTS: RawEvent[] = [
  ev(MARKET, [sym("maker"), addr(MAKER)], map({ pubkey: xdr.ScVal.scvBytes(Buffer.alloc(32, 9)), active: bool(true) })),
  ev(MARKET, [sym("maker_funds"), addr(MAKER)], map({ token: addr(USDC), delta: i128(10_000n * S), balance: i128(10_000n * S) })),
  series(1, 0, 1, 1_100_000n, EXP), // XLM put 0.11
  series(2, 0, 0, 1_150_000n, EXP), // XLM call 0.115
  series(3, 0, 0, 1_250_000n, EXP), // XLM call 0.125
  series(4, 0, 1, 1_152_000n, TEST_EXP, true), // TEST MODE
  fill(1, ALICE, vec([sym("Put"), u32(1)]), 0, 1000n * S, 2n * S, USDC, 110n * S),
  ev(MARKET, [sym("maker_funds"), addr(MAKER)], map({ token: addr(USDC), delta: i128(-108n * S), balance: i128(9892n * S) })),
  fill(2, ALICE, vec([sym("CallSpread"), u32(2), u32(3)]), 0, 1000n * S, 3n * S, USDC, 10n * S),
  fill(3, BOB, vec([sym("CoveredCall"), u32(2)]), 1, 500n * S, S, XLM, 500n * S), // Bob writes, maker holds
  fill(4, ALICE, vec([sym("Put"), u32(4)]), 0, 100n * S, S / 2n, USDC, 1152n * S / 100n), // test
  ev(GUARD, [sym("fixing"), u32(0), u64(TEST_EXP)], map({ source: u32(0), price: i128(11_303_257_062_488n), ts: u64(TEST_EXP) })),
  ev(GUARD, [sym("settled"), u32(0), u64(TEST_EXP)], map({
    price: i128(11_299_568_962_037n), rule: u32(1),
    used: vec([sv(0, 11_303_257_062_488n, TEST_EXP), sv(1, 11_299_568_962_037n, TEST_EXP - 1600)]), rejected: vec([sv(2, 12_000_000_000_000n, TEST_EXP - 100)]),
  })),
  ev(MARKET, [sym("settle"), u32(0), u64(TEST_EXP)], map({ price: i128(1_129_956n), rule: u32(1) })),
  ev(MARKET, [sym("claim"), u64(4)], map({ holder: addr(ALICE), holder_payout: i128(2_204_400n), writer: addr(MAKER), writer_payout: i128(112_995_600n), token: addr(USDC) })),
];

const BACKENDS = ["sqlite", "postgres"] as const;
type Backend = (typeof BACKENDS)[number];

export async function emptyStore(kind: Backend): Promise<Store> {
  if (kind === "sqlite") return new SqliteStore(":memory:");
  const lite = new PGlite({ parsers: { 20: (v: string) => Number(v) } });
  return PgStore.open(await fromPglite(lite, "idx_test"));
}

async function load(kind: Backend) {
  const store = await emptyStore(kind);
  for (const e of EVENTS) assert.ok(await await store.apply(e, decode(e)));
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, explorer: "x", status: () => ({ ok: true }) };
  const get = (path: string) => handle(ctx, new URL(path, "http://x"));
  return { store, get };
}

/** one test per backend */
const both = (name: string, fn: (kind: Backend) => Promise<void>) => {
  for (const kind of BACKENDS) test(`${name} [${kind}]`, () => fn(kind));
};

test("decodes every event kind", () => {
  const kinds = EVENTS.map((e) => decode(e)?.kind);
  assert.deepEqual([...new Set(kinds)].sort(), ["claim", "fill", "fixing", "maker", "maker_funds", "series", "settle", "settled"]);
  const f = decode(EVENTS[8]) as any;
  assert.deepEqual(f.instrument, { type: "CallSpread", legs: [2, 3] });
  assert.equal(decode(ev(MARKET, [sym("other")], vec([]))), null);
});

both("apply is idempotent", async (kind) => {
  const { store, get } = await load(kind);
  for (const e of EVENTS) assert.equal(await store.apply(e, decode(e)), false);
  assert.equal(((await get("/positions?include_test=1")).body as any).positions.length, 4);
  assert.equal((await store.get<any>("SELECT COUNT(*) n FROM events"))!.n, EVENTS.length);
});

both("stats exclude test mode and count open interest + locked collateral", async (kind) => {
  const s: any = (await (await load(kind)).get("/stats")).body;
  assert.equal(s.fills, 3);
  assert.equal(s.open_positions, 3);
  assert.equal(s.open_interest.XLM, "2500.0000000");
  assert.deepEqual(s.locked_collateral, { USDC: "120.0000000", XLM: "500.0000000" });
  assert.equal(s.premium_volume_usdc, "6.0000000");
  assert.equal(s.settled_expiries, 0, "the only settlement is a test expiry");
  assert.equal(s.live_series, 3);
  assert.equal(s.traders, 2);
});

both("positions: holder/writer from side, legs joined, filters", async (kind) => {
  const { get } = await load(kind);
  const p3: any = (await get("/positions/3")).body;
  assert.equal(p3.holder, MAKER);
  assert.equal(p3.writer, BOB);
  assert.equal(p3.taker_side, "sell");
  assert.equal(p3.collateral_token, "XLM");
  assert.equal(p3.legs[0].strike, "0.1150000");
  assert.equal(((await get(`/positions?account=${BOB}`)).body as any).positions.length, 1);
  assert.equal(((await get(`/positions?account=${ALICE}`)).body as any).positions.length, 2, "test position hidden");
  const p4: any = (await get("/positions/4")).body;
  assert.equal(p4.status, "claimed");
  assert.equal(p4.holder_payout, "0.2204400");
  assert.equal(p4.test, true);
  assert.equal((await get("/positions/99")).status, 404);
});

both("settlements carry sources, rule, rejected values, and the test flag", async (kind) => {
  const { get } = await load(kind);
  assert.equal(((await get("/settlements")).body as any).settlements.length, 0);
  const all: any = (await get("/settlements?include_test=1")).body;
  assert.equal(all.settlements.length, 1);
  const s = all.settlements[0];
  assert.equal(s.rule, "median");
  assert.equal(s.price, "0.11299568962037");
  assert.deepEqual(s.used.map((u: any) => u.source), ["reflector_cex", "chainlink"]);
  assert.equal(s.rejected[0].source, "redstone");
  assert.equal(s.test, true);
  assert.ok(s.market_tx);
  const one: any = (await get(`/settlements/XLM/${TEST_EXP}`)).body;
  assert.equal(one.fixings.length, 1);
  assert.equal(one.settlement.expiry, TEST_EXP);
});

both("a late settlement is flagged, with the expiry whose data gave the price", async (kind) => {
  const { store, get } = await load(kind);
  const [own, later, normal] = [TEST_EXP - 5 * DAY, TEST_EXP - 4 * DAY, TEST_EXP - 3 * DAY];
  const settled = (e: number, rule: number) => ev(GUARD, [sym("settled"), u32(0), u64(e)], map({ price: i128(11_816_899_230_513n), rule: u32(rule), used: vec([sv(1, 11_816_899_230_513n, e - 4441)]), rejected: vec([]) }));
  // the guard emits settled_late before settled, in the same transaction
  const late = (e: number, from: number) => ev(GUARD, [sym("settled_late"), u32(0), u64(e)], map({ price: i128(11_816_899_230_513n), price_from: u64(from) }));
  for (const e of [series(50, 0, 1, 1_100_000n, own), series(51, 0, 1, 1_100_000n, later), series(52, 0, 1, 1_100_000n, normal),
    late(own, own), settled(own, 4), late(later, normal), settled(later, 4), settled(normal, 4)]) assert.ok(await store.apply(e, decode(e)));
  const rows = ((await get("/settlements?asset=XLM")).body as any).settlements;
  assert.deepEqual(rows.map((s: any) => [s.expiry, s.rule, s.late, s.price_from]), [
    [normal, "degraded", false, null], // a normal fallback: same rule, not late
    [later, "degraded", true, normal],
    [own, "degraded", true, own],
  ]);
  assert.equal(rows[2].price_from_iso, new Date(own * 1000).toISOString());
  assert.equal(((await get(`/settlements/XLM/${own}`)).body as any).settlement.late, true);
});

both("our test buyers count in no fills, volume or traders", async (kind) => {
  const { store } = await load(kind);
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, explorer: "x", status: () => ({ ok: true }), testTakers: new Set([BOB]) };
  const s: any = (await handle(ctx, new URL("/stats", "http://x"))).body;
  assert.deepEqual([s.fills, s.traders, s.premium_volume_usdc], [2, 1, "5.0000000"]);
  assert.equal(s.open_interest.XLM, "2500.0000000", "open interest and collateral stay what the contract holds");
  const m: any = (await handle(ctx, new URL(`/makers/${MAKER}`, "http://x"))).body;
  assert.deepEqual([m.fills, m.premium_volume_usdc, m.test_fills_excluded], [2, "5.0000000", 2]);
});

both("stats: fills are split between the agent's demo account and everyone else, test buyers in neither", async (kind) => {
  const { store } = await load(kind);
  const taker = (await store.get<any>("SELECT taker FROM positions WHERE test = 0 AND taker <> ? LIMIT 1", BOB))!.taker;
  const stats = async (over: Partial<Ctx>): Promise<any> => (await handle({
    store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, explorer: "x", status: () => ({ ok: true }), ...over,
  }, new URL("/stats", "http://x"))).body;
  const none = await stats({});
  assert.deepEqual(none.fills_by, { agent_demo: 0, others: none.fills });
  const split = await stats({ demoAccounts: new Set([taker]) });
  assert.equal(split.fills, none.fills, "the demo account stays counted");
  assert.deepEqual(split.fills_by, { agent_demo: 2, others: none.fills - 2 });
  assert.ok(split.fills_by.others > 0);
  const real = await stats({ demoAccounts: new Set([taker]), testTakers: new Set([BOB]) });
  assert.deepEqual([real.fills, real.fills_by], [2, { agent_demo: 2, others: 0 }]);
  assert.deepEqual(real.self_registered_makers.fills_by, { agent_demo: 0, others: 0 });
});

test("the account lists: valid addresses, each once, and the agent's demo account is not a test buyer", () => {
  const a = JSON.parse(readFileSync(new URL("../../deployments/testnet-accounts.json", import.meta.url), "utf8"));
  for (const list of [a.test_takers, a.test_hosted_makers]) {
    const addrs = list.map((x: any) => x.address);
    assert.equal(new Set(addrs).size, addrs.length);
    for (const x of addrs) assert.ok(StrKey.isValidEd25519PublicKey(x) || StrKey.isValidContract(x), x);
  }
  for (const d of a.agent_accounts) assert.ok(!a.test_takers.some((x: any) => x.address === d.address));
});

both("settlements: test-mode expiries are dropped before the limit, so ?limit=1 is the latest real one", async (kind) => {
  const { store, get } = await load(kind);
  // a real expiry settled a day before the (newer) test one
  const REAL = TEST_EXP - DAY;
  for (const e of [
    series(50, 0, 1, 1_100_000n, REAL),
    ev(MARKET, [sym("settle"), u32(0), u64(REAL)], map({ price: i128(1_120_000n), rule: u32(1) })),
  ]) await store.apply(e, decode(e));
  const one: any = (await get("/settlements?limit=1")).body;
  assert.equal(one.settlements.length, 1, "the newest settlement is a test one: it must not hide the real one");
  assert.equal(one.settlements[0].expiry, REAL);
  assert.equal(one.settlements[0].test, false);
  const withTest: any = (await get("/settlements?limit=1&include_test=1")).body;
  assert.equal(withTest.settlements[0].expiry, TEST_EXP);
});

both("quoter inventory: vault, locked, net exposure by series", async (kind) => {
  const inv: any = (await (await load(kind)).get("/quoter/inventory")).body;
  assert.deepEqual(inv.vault.map((v: any) => [v.token, v.balance]), [["USDC", "9892.0000000"]]);
  const net = Object.fromEntries(inv.net.map((n: any) => [n.series.id, n.net_size]));
  // short 1000 put(1); call spread sold: short 1000 call(2), long 1000 call(3); covered call bought: long 500 call(2)
  assert.deepEqual(net, { 1: "-1000.0000000", 2: "-500.0000000", 3: "1000.0000000" });
  assert.deepEqual(inv.locked_as_writer, [{ token: "USDC", amount: "120.0000000" }]);
});

both("makers: config joined with the on-chain registry, vault, fills (test mode excluded)", async (kind) => {
  const { store } = await load(kind);
  const GHOST = "GDGHOSTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const cfg = [
    { id: "ref", name: "Reference", operator: "us", address: MAKER, rfq_url: "http://r", strategy: { summary: "s" } },
    { id: "ghost", name: "Ghost", operator: "us", address: GHOST, rfq_url: "http://g", strategy: { summary: "s" } },
  ];
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, makersConfig: () => cfg, explorer: "x", status: () => ({ ok: true }) };
  const body: any = (await handle(ctx, new URL("/makers", "http://x"))).body;
  assert.deepEqual(body.makers.map((m: any) => [m.id, m.verified, m.on_chain.registered]), [["ref", true, true], ["ghost", false, false]]);
  const ref = body.makers[0];
  const expected = (await store.get<any>("SELECT COUNT(*) AS n FROM positions WHERE maker = ? AND test = 0", MAKER))!.n;
  assert.ok(expected > 0);
  assert.equal(ref.fills, expected);
  assert.equal(ref.on_chain.pubkey, "09".repeat(32));
  assert.deepEqual(ref.vault.map((v: any) => [v.token, v.balance]), [["USDC", "9892.0000000"]]);
  assert.deepEqual(ref.locked_as_writer, [{ token: "USDC", amount: "120.0000000" }]);
  assert.equal(((await handle(ctx, new URL("/makers/ref", "http://x"))).body as any).address, MAKER);
  assert.equal((await handle(ctx, new URL("/makers/nobody", "http://x"))).status, 404);
});

both("self-registered makers: discovered from join_as_maker / maker_left events, listed apart, URL shown only while active", async (kind) => {
  const { store } = await load(kind);
  const OPEN = "GBPKSCWDA7PAXA65ISTAU34QBB2MT7YT7P3ZOQVBIPROXZMNJAWYDKOF";
  const BANNED = "GASWUNBCLBBQMDKCUUHFGJNKY4VMA4T7FT32JDXVZFCKARZTOFJEH226";
  const pk = (n: number) => xdr.ScVal.scvBytes(Buffer.alloc(32, n));
  const str = (x: string) => xdr.ScVal.scvString(x);
  const joined = (a: string, n: number, url: string) => [
    ev(MARKET, [sym("maker"), addr(a)], map({ pubkey: pk(n), active: bool(true) })),
    ev(MARKET, [sym("maker_joined"), addr(a)], map({ pubkey: pk(n), rfq_url: str(url) })),
  ];
  const evs = [
    ...joined(OPEN, 5, "https://quotes.example/rfq"),
    ...joined(BANNED, 6, "https://bad.example"),
    ev(MARKET, [sym("maker_left"), addr(BANNED)], map({ banned: bool(true) })),
    ev(MARKET, [sym("maker"), addr(BANNED)], map({ pubkey: pk(6), active: bool(false) })),
  ];
  assert.deepEqual(decode(evs[1]), { kind: "maker_joined", maker: OPEN, pubkey: "05".repeat(32), rfqUrl: "https://quotes.example/rfq" });
  for (const e of evs) assert.ok(await store.apply(e, decode(e)));
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, makersConfig: () => [], explorer: "x", status: () => ({ ok: true }) };
  const list: any = (await handle(ctx, new URL("/makers?open=1", "http://x"))).body;
  assert.deepEqual(list.makers.map((m: any) => [m.id, m.name, m.address, m.rfq_url]), [["open-gbpksdkof", "quotes.example (self-registered)", OPEN, "https://quotes.example/rfq"]]);
  const all: any = (await handle(ctx, new URL("/makers", "http://x"))).body;
  const open = all.makers.find((m: any) => m.address === OPEN);
  assert.deepEqual([open.self_registered, open.verified, open.enabled, open.banned, open.operator], [true, true, true, false, "self-registered (join_as_maker)"]);
  const banned = all.makers.find((m: any) => m.address === BANNED);
  assert.deepEqual([banned.self_registered, banned.verified, banned.enabled, banned.banned, banned.rfq_url], [true, false, false, true, null]);
  assert.equal(((await handle(ctx, new URL("/makers/open-gbpksdkof", "http://x"))).body as any).address, OPEN);
  // a later leave (not banned) keeps the row, inactive
  const left = ev(MARKET, [sym("maker_left"), addr(OPEN)], map({ banned: bool(false) }));
  await store.apply(left, decode(left));
  assert.deepEqual(((await handle(ctx, new URL("/makers?open=1", "http://x"))).body as any).makers, []);
});

both("self-trading can't inflate the headline: self-registered makers' fills and volume are reported apart", async (kind) => {
  const { store } = await load(kind);
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, makersConfig: () => [], explorer: "x", status: () => ({ ok: true }) };
  const stats = async () => (await handle(ctx, new URL("/stats", "http://x"))).body as any;
  const before = await stats();
  const OPEN = "GBPKSCWDA7PAXA65ISTAU34QBB2MT7YT7P3ZOQVBIPROXZMNJAWYDKOF";
  const RICH = "GASWUNBCLBBQMDKCUUHFGJNKY4VMA4T7FT32JDXVZFCKARZTOFJEH226";
  const SELF = "GDPA7AYIGHAKPPMAW7PK5F5JGDUO22ISEJ2Y7RGJQ4BBPXVWI3KQOBBL"; // the maker's own second account
  const join = (a: string, n: number) => [
    ev(MARKET, [sym("maker"), addr(a)], map({ pubkey: xdr.ScVal.scvBytes(Buffer.alloc(32, n)), active: bool(true) })),
    ev(MARKET, [sym("maker_joined"), addr(a)], map({ pubkey: xdr.ScVal.scvBytes(Buffer.alloc(32, n)), rfq_url: xdr.ScVal.scvString(`https://m${n}.example`) })),
  ];
  const funds = (a: string, bal: bigint) => ev(MARKET, [sym("maker_funds"), addr(a)], map({ token: addr(USDC), delta: i128(bal), balance: i128(bal) }));
  const selfFill = (pos: number) =>
    ev(MARKET, [sym("fill"), u64(pos), addr(OPEN), addr(SELF)],
      map({ instrument: vec([sym("Put"), u32(1)]), side: u32(0), size: i128(1000n * S), premium: i128(50n * S), collateral_token: addr(USDC), collateral: i128(110n * S), nonce: u64(pos) }));
  for (const e of [...join(OPEN, 21), ...join(RICH, 22), funds(OPEN, 200n * S), funds(RICH, 900n * S), selfFill(40), selfFill(41), selfFill(42)])
    assert.ok(await store.apply(e, decode(e)));
  const after = await stats();
  assert.equal(after.fills, before.fills, "headline fills: our makers only");
  assert.equal(after.premium_volume_usdc, before.premium_volume_usdc);
  assert.equal(after.traders, before.traders);
  assert.deepEqual(after.self_registered_makers, { makers: 2, fills: 3, fills_by: { agent_demo: 0, others: 3 }, premium_volume_usdc: "150.0000000", traders: 1 });
  // a maker we host is counted apart from the independent ones, and our own test account nowhere
  assert.deepEqual(after.hosted_makers, { makers: 0, fills: 0, fills_by: { agent_demo: 0, others: 0 }, premium_volume_usdc: "0.0000000", traders: 0 });
  const hosted = { base: "https://m21.example", tests: new Set<string>() };
  const rejoin = ev(MARKET, [sym("maker_joined"), addr(OPEN)], map({ pubkey: xdr.ScVal.scvBytes(Buffer.alloc(32, 23)), rfq_url: xdr.ScVal.scvString("https://m21.example/h/v1") }));
  await store.apply(rejoin, decode(rejoin));
  const view = async (c: Ctx, path: string) => (await handle(c, new URL(path, "http://x"))).body as any;
  const h = await view({ ...ctx, hosted }, "/stats");
  assert.deepEqual([h.fills, h.self_registered_makers.makers, h.self_registered_makers.fills, h.hosted_makers.makers, h.hosted_makers.fills], [before.fills, 1, 0, 1, 3]);
  const m = await view({ ...ctx, hosted }, `/makers/${OPEN}`);
  assert.deepEqual([m.hosted, m.operator, m.self_registered], [true, "owner's rules and funds, hosted by Ombrelle", true]);
  const t = await view({ ...ctx, hosted: { ...hosted, tests: new Set([OPEN]) } }, "/stats");
  assert.deepEqual([t.fills, t.self_registered_makers.makers, t.hosted_makers.makers, t.hosted_makers.fills], [before.fills, 1, 0, 0]);
  // discovery list: richest free vault first, balances included for the gateway's read order
  const list: any = (await handle(ctx, new URL("/makers?open=1", "http://x"))).body;
  assert.deepEqual(list.makers.map((m: any) => [m.address, m.vault_usdc]), [[RICH, "900.0000000"], [OPEN, "200.0000000"]]);
});

both("claim_to (CAP-84): muxed payouts on positions, settlements and /custodians/:address/payouts", async (kind) => {
  const { store } = await load(kind);
  const CUST = StrKey.encodeContract(Buffer.alloc(32, 7)); // a custodial smart account
  const MAX = 0xffff_ffff_ffff_ffffn;
  const mux = (pos: number, id: bigint | null, amount: bigint) =>
    ev(MARKET, [sym("muxed_payout"), u64(pos), addr(CUST)], map({ muxed_id: id === null ? xdr.ScVal.scvVoid() : u64(id), amount: i128(amount), token: addr(USDC) }));
  const claim = (pos: number, h: bigint, w: bigint) =>
    ev(MARKET, [sym("claim"), u64(pos)], map({ holder: addr(CUST), holder_payout: i128(h), writer: addr(MAKER), writer_payout: i128(w), token: addr(USDC) }));
  const extra = [
    series(5, 0, 1, 1_100_000n, TEST_EXP, true), // test-mode put, already expired
    fill(10, CUST, vec([sym("Put"), u32(5)]), 0, 100n * S, S / 10n, USDC, 11n * S),
    fill(11, CUST, vec([sym("Put"), u32(5)]), 0, 100n * S, S / 10n, USDC, 11n * S),
    fill(12, CUST, vec([sym("Put"), u32(5)]), 0, 100n * S, S / 10n, USDC, 11n * S),
    fill(13, CUST, vec([sym("Put"), u32(1)]), 0, 100n * S, S / 10n, USDC, 11n * S), // non-test
    mux(10, 1n, 2n * S), claim(10, 2n * S, 9n * S),
    mux(11, 1n, 3n * S), claim(11, 3n * S, 8n * S),
    mux(12, MAX, 0n), claim(12, 0n, 11n * S),
    mux(13, null, S), claim(13, S, 10n * S),
  ];
  for (const e of extra) assert.ok(await store.apply(e, decode(e)));
  assert.equal(decode(extra[5])!.kind, "muxed_payout");
  const ctx: Ctx = { store, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, explorer: "x", status: () => ({ ok: true }) };
  const get = async (path: string) => (await handle(ctx, new URL(path, "http://x"))).body as any;
  const W1 = muxedStrkey(CUST, 1n);

  const p10 = await get("/positions/10");
  assert.equal(p10.payout_to, W1);
  assert.equal(p10.muxed_id, "1");
  assert.equal(p10.muxed_payouts[0].amount, "2.0000000");
  assert.equal((await get("/positions/12")).muxed_id, MAX.toString(), "u64::MAX survives (stored as text)");
  assert.equal((await get("/positions/13")).payout_to, CUST, "plain address: no id");
  assert.equal((await get("/positions/1")).payout_to, null, "a plain claim has no muxed payout");

  const det = await get(`/settlements/XLM/${TEST_EXP}`);
  assert.deepEqual(det.payouts.map((x: any) => [x.position, x.muxed_id]), [["10", "1"], ["11", "1"], ["12", MAX.toString()]]);

  // per-id totals; test mode only with include_test=1
  const all = await get(`/custodians/${CUST}/payouts?include_test=1`);
  assert.deepEqual(all.clients.map((c: any) => [c.muxed_id, c.payouts, c.totals.USDC]), [["1", 2, "5.0000000"], [MAX.toString(), 1, "0.0000000"], [null, 1, "1.0000000"]]);
  assert.equal(all.clients[0].payout_to, W1);
  assert.equal(all.totals.USDC, "6.0000000");
  const live = await get(`/custodians/${CUST}/payouts`);
  assert.deepEqual(live.clients.map((c: any) => c.muxed_id), [null]);
  assert.equal(live.excludes_test_mode, true);
  assert.equal((await handle(ctx, new URL(`/custodians/${CUST}`, "http://x"))).status, 404);

  // idempotent
  for (const e of extra) assert.equal(await store.apply(e, decode(e)), false);
  assert.equal((await get(`/custodians/${CUST}/payouts?include_test=1`)).totals.USDC, "6.0000000");
});

both("series and expiries endpoints", async (kind) => {
  const { get } = await load(kind);
  assert.equal(((await get("/series?asset=XLM&status=live")).body as any).series.length, 3);
  assert.equal(((await get("/series?include_test=1")).body as any).series.length, 4);
  assert.equal(((await get("/series?kind=call")).body as any).series.length, 2);
  assert.deepEqual(((await get("/expiries")).body as any).expiries, [{ asset: "XLM", expiry: EXP, expiry_iso: new Date(EXP * 1000).toISOString(), series: 3 }]);
  assert.equal((await get("/nope")).status, 404);
});

test("decimal formatting and cursor ledger", () => {
  assert.equal(dec(1n), "0.0000001");
  assert.equal(dec(-25_000_000n), "-2.5000000");
  assert.equal(dec("11299568962037", 14), "0.11299568962037");
  assert.equal(cursorLedger(((6288437n << 32n) + 5n).toString().padStart(19, "0") + "-0000000001"), 6288437);
});
