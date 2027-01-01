// Option tokens in the indexer: market events (tokens, tokenized, exit,
// redeem) + the token contracts' own SEP-41 events (mint, burn, transfer),
// on SQLite and Postgres (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, nativeToScVal, xdr, StrKey } from "@stellar/stellar-sdk";
import { decode, type RawEvent } from "../src/decode.ts";
import { cursorLedger, ingestTokens } from "../src/ingest.ts";
import { PgStore, SqliteStore, type Store } from "../src/store.ts";
import { PGlite } from "@electric-sql/pglite";
import { fromPglite } from "../../shared/src/db.ts";
import { handle, type Ctx } from "../src/api.ts";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const EXP = Math.floor(NOW / DAY) * DAY + DAY + 8 * 3600;
const MARKET = StrKey.encodeContract(Buffer.alloc(32, 1));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 3));
const XLM = StrKey.encodeContract(Buffer.alloc(32, 4));
const LONG = StrKey.encodeContract(Buffer.alloc(32, 7));
const SHORT = StrKey.encodeContract(Buffer.alloc(32, 8));
const MAKER = Keypair.random().publicKey();
const ALICE = Keypair.random().publicKey();
const CAROL = Keypair.random().publicKey();
const S = 10_000_000n;

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: "i128" });
const addr = (a: string) => nativeToScVal(a, { type: "address" });
const bool = (b: boolean) => xdr.ScVal.scvBool(b);
const vec = (xs: xdr.ScVal[]) => xdr.ScVal.scvVec(xs);
const map = (f: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(f).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: f[k] })));
const PUT = vec([sym("Put"), u32(1)]);

let seq = 0;
function ev(contract: string, topics: xdr.ScVal[], value: xdr.ScVal): RawEvent {
  seq++;
  return {
    id: `${String(seq).padStart(19, "0")}-0000000001`, ledger: 1000 + seq, closedAt: new Date((NOW - 3600 + seq) * 1000).toISOString(),
    txHash: seq.toString(16).padStart(64, "0"), contractId: contract, topics, value,
  };
}
const mint = (tok: string, to: string, a: bigint) => ev(tok, [sym("mint"), addr(to)], i128(a));
const burn = (tok: string, from: string, a: bigint) => ev(tok, [sym("burn"), addr(from)], i128(a));
const transfer = (tok: string, from: string, to: string, a: bigint) => ev(tok, [sym("transfer"), addr(from), addr(to)], i128(a));

const EVENTS: RawEvent[] = [
  ev(MARKET, [sym("series"), u32(1)], map({ underlying: u32(0), kind: u32(1), strike: i128(1_100_000n), expiry: u64(EXP), test: bool(false) })),
  // Alice buys 1000 puts: fill, tokens deployed, tokenised (LONG Alice, SHORT maker)
  ev(MARKET, [sym("fill"), u64(1), addr(MAKER), addr(ALICE)], map({
    instrument: PUT, side: u32(0), size: i128(1000n * S), premium: i128(2n * S), collateral_token: addr(USDC), collateral: i128(110n * S), nonce: u64(1),
  })),
  ev(MARKET, [sym("tokens")], map({ instrument: PUT, long: addr(LONG), short: addr(SHORT), underlying: u32(0), expiry: u64(EXP) })),
  mint(LONG, ALICE, 1000n * S),
  mint(SHORT, MAKER, 1000n * S),
  ev(MARKET, [sym("tokenized"), u64(1)], map({ instrument: PUT, holder: addr(ALICE), writer: addr(MAKER), size: i128(1000n * S), collateral: i128(110n * S), migrated: bool(false) })),
  // Alice sends 300 LONG to Carol (only the token contract sees it)
  transfer(LONG, ALICE, CAROL, 300n * S),
  // Alice sells 200 LONG back; the maker nets 200 pairs (22 USDC to its vault)
  transfer(LONG, ALICE, MAKER, 200n * S),
  ev(MARKET, [sym("exit"), addr(MAKER), addr(ALICE)], map({ instrument: PUT, side: u32(2), size: i128(200n * S), premium: i128(S), collateral: i128(0n), nonce: u64(2) })),
  burn(LONG, MAKER, 200n * S),
  burn(SHORT, MAKER, 200n * S),
  ev(MARKET, [sym("redeem"), addr(MAKER)], map({ instrument: PUT, leg: u32(2), amount: i128(200n * S), payout: i128(22n * S), token: addr(USDC), muxed_id: xdr.ScVal.scvVoid(), to_vault: bool(true) })),
];
const AFTER: RawEvent[] = [
  // settled at 0.10: Carol redeems 300 LONG to her muxed id 5
  ev(MARKET, [sym("settle"), u32(0), u64(EXP)], map({ price: i128(1_000_000n), rule: u32(1) })),
  burn(LONG, CAROL, 300n * S),
  ev(MARKET, [sym("redeem"), addr(CAROL)], map({ instrument: PUT, leg: u32(0), amount: i128(300n * S), payout: i128(3n * S), token: addr(USDC), muxed_id: u64(5), to_vault: bool(false) })),
];

async function store(kind: "sqlite" | "postgres"): Promise<Store> {
  if (kind === "sqlite") return new SqliteStore(":memory:");
  return PgStore.open(await fromPglite(new PGlite({ parsers: { 20: (v: string) => Number(v) } }), "idx_tok"));
}

for (const kind of ["sqlite", "postgres"] as const) {
  test(`option tokens: pools, balances from token events, exits, redemptions [${kind}]`, async () => {
    const st = await store(kind);
    for (const e of EVENTS) assert.ok(await st.apply(e, decode(e)));
    for (const e of EVENTS) assert.equal(await st.apply(e, decode(e)), false, "idempotent");
    const ctx: Ctx = { store: st, now: () => NOW, usdc: USDC, xlm: XLM, maker: MAKER, explorer: "x", status: () => ({ ok: true }) };
    const get = async (p: string) => (await handle(ctx, new URL(p, "http://x"))).body as any;

    const pos = await get("/positions/1");
    assert.equal(pos.status, "tokenized");
    const list = await get("/tokens");
    assert.equal(list.tokens.length, 1);
    const t = list.tokens[0];
    assert.equal(t.instrument_key, "Put:1");
    assert.equal(t.long_supply, "800.0000000");
    assert.equal(t.short_supply, "800.0000000");
    assert.equal(t.pool_collateral, "88.0000000");
    assert.equal(t.settled, false);

    const h = await get(`/tokens/${SHORT}/holders`);
    assert.deepEqual(h.long, [{ holder: ALICE, balance: "500.0000000" }, { holder: CAROL, balance: "300.0000000" }]);
    assert.deepEqual(h.short, [{ holder: MAKER, balance: "800.0000000" }]);

    const d = await get(`/tokens/${LONG}`);
    assert.equal(d.early_exits.length, 1);
    assert.equal(d.early_exits[0].taker_side, "sell_long");
    assert.equal(d.redemptions[0].leg, "pair");
    assert.equal(d.redemptions[0].to_vault, true);
    assert.ok(d.moves.some((m: any) => m.kind === "transfer" && m.to === CAROL));

    const mine = await get(`/tokens?holder=${CAROL}`);
    assert.deepEqual(mine.tokens[0].balance, { long: "300.0000000", short: "0.0000000" });

    const stats = await get("/stats");
    assert.equal(stats.open_interest.XLM, "800.0000000", "LONG supply until settlement");
    assert.equal(stats.locked_collateral.USDC, "88.0000000");
    assert.equal(stats.open_positions, 2, "ALICE and CAROL each hold LONG");
    const m = ((await handle({ ...ctx, makersConfig: () => [{ id: "m", name: "M", address: MAKER } as any] }, new URL("/makers", "http://x"))).body as any).makers.find((x: any) => x.address === MAKER);
    assert.equal(m.open_positions, 1, "the maker holds SHORT on one option");
    assert.deepEqual(m.locked_as_writer, [{ token: "USDC", amount: "88.0000000" }]);
    const inv = await get(`/quoter/inventory?maker=${MAKER}`);
    assert.deepEqual(inv.net.map((n: any) => [n.series.id, n.net_size]), [[1, "-800.0000000"]], "maker is short its SHORT balance");

    for (const e of AFTER) await st.apply(e, decode(e));
    const t2 = (await get("/tokens")).tokens[0];
    assert.equal(t2.settled, true);
    assert.equal(t2.long_supply, "500.0000000");
    assert.equal(t2.pool_collateral, "85.0000000");
    const r = await get(`/redemptions?holder=${CAROL}`);
    assert.equal(r.redemptions[0].muxed_id, "5");
    assert.equal(r.redemptions[0].payout, "3.0000000");
    const cust = await get(`/custodians/${CAROL}/payouts`);
    assert.deepEqual(cust.clients.map((c: any) => [c.muxed_id, c.totals.USDC, c.positions]), [["5", "3.0000000", ["redeem:Put:1"]]]);
    assert.ok(cust.clients[0].payout_to.startsWith("M"));
    assert.equal((await get("/stats")).open_interest.XLM, "0.0000000");
    assert.equal((await get("/stats")).open_positions, 0);
    assert.equal((await get("/exits")).early_exits.length, 1);
  });
}

test("decodes a muxed token transfer", () => {
  const e = ev(LONG, [sym("transfer"), addr(ALICE), addr(CAROL)], map({ to_muxed_id: u64(9), amount: i128(5n) }));
  assert.deepEqual(decode(e), { kind: "token_move", from: ALICE, to: CAROL, amount: 5n, muxedId: 9n });
});

test("after a long stop the indexer reads to the end: the RPC covers 10,000 ledgers a call, and refuses a cursor with a range", async () => {
  const at = (ledger: number) => `${BigInt(ledger) << 32n}-0000000000`;
  const moves = [5_000, 15_000, 25_000, 29_999];
  const asked: any[] = [];
  const server = {
    getLatestLedger: async () => ({ sequence: 30_000 }),
    getHealth: async () => ({ oldestLedger: 0 }),
    getEvents: async (r: any) => {
      if (r.cursor && (r.startLedger || r.endLedger)) throw new Error("ledger ranges and cursor cannot both be set");
      asked.push(r);
      const from = r.startLedger ?? cursorLedger(r.cursor) + 1;
      const to = Math.min(from + 9_999, 30_000);
      const events = moves.filter((l) => l >= from && l <= to).map((l) => ({ id: `e${l}`, ledger: l, ledgerClosedAt: 0, txHash: "", contractId: "", topic: [], value: nativeToScVal(0) }));
      return { events, cursor: at(to), latestLedger: 30_000 };
    },
  };
  const applied: string[] = [];
  const saved: string[] = [];
  const store = {
    get: async () => ({ v: "1000" }),
    all: async (q: string, ...p: any[]) => (q.startsWith("SELECT") ? [{ instrument: "i", long_token: "L", short_token: "S", created_ledger: 1, fetched: 1 }] : (saved.push(p[0]), [])),
    apply: async (raw: RawEvent) => (applied.push(raw.id), true),
  };
  await ingestTokens(server as any, store as any, 0);
  assert.deepEqual(applied, moves.map((l) => `e${l}`));
  assert.equal(asked.length, 3);
  assert.deepEqual(saved, ["30000"]);
});
