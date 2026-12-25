// Read API for the front end and the quoter. Shapes are documented in
// docs/api.md; the front is built from them, so change both together.
//
// Conventions: amounts and prices are decimal strings (7 dp, the on-chain
// precision; oracle prices 14 dp in *_14 fields too), times are unix seconds
// plus ISO strings, assets are "XLM" | "BTC". Test-mode series and anything
// attached to them are excluded unless ?include_test=1.
import type { Store } from "./store.ts";
import { muxedStrkey } from "../../shared/src/muxed.ts";
import { openMakerId, openMakerLabel } from "../../shared/src/openmakers.ts";

export const ASSET = ["XLM", "BTC"] as const;
const KIND = ["call", "put"] as const;
const RULES = ["pyth_preferred", "median", "outlier_dropped", "extended_window", "degraded"] as const;
const SOURCES = ["reflector_cex", "chainlink", "redstone", "pyth_pro"] as const;

export function dec(v: string | bigint | null | undefined, dp = 7): string | null {
  if (v === null || v === undefined) return null;
  let s = BigInt(v).toString();
  const neg = s.startsWith("-");
  if (neg) s = s.slice(1);
  s = s.padStart(dp + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -dp)}.${s.slice(-dp)}`;
}
const iso = (t: number | null) => (t === null || t === undefined ? null : new Date(t * 1000).toISOString());
const assetIdx = (a: string | null) => (a === null ? null : ASSET.indexOf(a.toUpperCase() as any));

export interface Ctx {
  store: Store;
  now: () => number;
  usdc: string;
  xlm: string;
  maker: string;
  /** deployments/makers.json entries (off-chain names, endpoints, strategies) */
  makersConfig?: () => { id: string; name: string; operator: string; address: string; rfq_url: string; enabled?: boolean; strategy: unknown }[];
  /** hosted makers (DECISIONS E24): the service's base URL, and our own test accounts, which count nowhere */
  hosted?: { base: string; tests: ReadonlySet<string> };
  /** accounts we buy with to check the live service: their fills count in no fills, volume or traders */
  testTakers?: ReadonlySet<string>;
  /** smart accounts our hosted agent trades for: counted, and shown apart in `fills_by` */
  demoAccounts?: ReadonlySet<string>;
  explorer: string;
  status: () => Record<string, unknown>;
}
export interface Response {
  status: number;
  body: unknown;
}

/** settlements with the late rule's `price_from` (null for a normal settlement) */
const SETTLEMENTS =
  "SELECT settlements.*, (SELECT l.price_from FROM late_settlements l WHERE l.underlying = settlements.underlying AND l.expiry = settlements.expiry) AS late_from FROM settlements";

/** SQL condition and parameters that leave our test buyers out */
const realTakers = (ctx: Ctx): [string, string[]] => {
  const t = [...(ctx.testTakers ?? [])];
  return t.length ? [`taker NOT IN (${t.map(() => "?").join(",")})`, t] : ["1 = 1", t];
};

const tokenName = (ctx: Ctx, t: string) => (t === ctx.usdc ? "USDC" : t === ctx.xlm ? "XLM" : t);

function seriesOut(s: any) {
  return {
    id: s.id,
    asset: ASSET[s.underlying],
    kind: KIND[s.kind],
    strike: dec(s.strike),
    expiry: s.expiry,
    expiry_iso: iso(s.expiry),
    test: !!s.test,
    listed_at: s.listed_at,
    tx_hash: s.tx_hash,
  };
}

const SIDES = ["buy", "sell", "sell_long", "buy_back"];
const LEGS = ["long", "short", "pair"];
function exitOut(r: any) {
  return {
    maker: r.maker, taker: r.taker, instrument_key: r.instrument, taker_side: SIDES[num(r.side)] ?? r.side,
    size: dec(r.size), premium: dec(r.premium), collateral_returned: dec(r.collateral), at: r.at, tx_hash: r.tx_hash,
  };
}
function redeemOut(r: any) {
  return {
    holder: r.holder, instrument_key: r.instrument, leg: LEGS[num(r.leg)] ?? r.leg, amount: dec(r.amount), payout: dec(r.payout),
    token: r.token, muxed_id: r.muxed_id, to_vault: !!num(r.to_vault), at: r.at, tx_hash: r.tx_hash,
  };
}

function positionOut(ctx: Ctx, p: any, series: Map<number, any>, payouts: Map<string, any[]>) {
  const legs = [p.leg1, p.leg2].filter((x) => x !== null).map((id: number) => (series.has(id) ? seriesOut(series.get(id)) : { id }));
  return {
    id: p.id,
    instrument: p.instrument, // Put | CoveredCall | CallSpread | PutSpread
    legs,
    asset: p.underlying === null ? null : ASSET[p.underlying],
    expiry: p.expiry,
    expiry_iso: iso(p.expiry),
    size: dec(p.size),
    premium: dec(p.premium),
    premium_token: "USDC",
    holder: p.holder,
    writer: p.writer,
    maker: p.maker,
    taker: p.taker,
    taker_side: SIDES[num(p.side)] ?? "sell",
    collateral: dec(p.collateral),
    collateral_token: tokenName(ctx, p.collateral_token),
    status: p.status, // open | claimed | tokenized (held as LONG/SHORT tokens: /tokens)
    holder_payout: dec(p.holder_payout),
    writer_payout: dec(p.writer_payout),
    payout_token: tokenName(ctx, p.collateral_token),
    opened_at: p.opened_at,
    open_tx: p.open_tx,
    claimed_at: p.claimed_at,
    claim_tx: p.claim_tx,
    ...payoutFields(payouts.get(p.id) ?? []),
    test: !!p.test,
  };
}

/** claim_to (CAP-84) payouts of some positions, in one query: the owner's payout sent to its own (muxed) address. */
async function payoutsOf(ctx: Ctx, positionIds: string[]): Promise<Map<string, any[]>> {
  const m = new Map<string, any[]>();
  const uniq = [...new Set(positionIds)];
  if (uniq.length === 0) return m;
  const rows = await ctx.store.all<any>(`SELECT * FROM payouts WHERE position_id IN (${uniq.map(() => "?").join(",")}) ORDER BY position_id, owner`, ...uniq);
  for (const r of rows) m.set(r.position_id, [...(m.get(r.position_id) ?? []), payoutOut(ctx, r)]);
  return m;
}
function payoutOut(ctx: Ctx, r: any) {
  return {
    position: r.position_id,
    owner: r.owner,
    payout_to: r.payout_to, // W... (contract + id), M... (account + id) or the plain owner address
    muxed_id: r.muxed_id, // u64 as a decimal string, null for a plain address
    amount: dec(r.amount),
    token: tokenName(ctx, r.token),
    paid_at: r.paid_at,
    tx_hash: r.tx_hash,
  };
}
function payoutFields(rows: any[]) {
  // one claim_to per position (only the caller's side is redirected)
  return { payout_to: rows[0]?.payout_to ?? null, muxed_id: rows[0]?.muxed_id ?? null, muxed_payouts: rows };
}

function settlementOut(s: any, test: boolean) {
  const sv = (xs: any[]) => xs.map((x) => ({ source: SOURCES[x.source], price: dec(x.price, 14), price_14: String(x.price), ts: x.ts }));
  return {
    asset: ASSET[s.underlying],
    expiry: s.expiry,
    expiry_iso: iso(s.expiry),
    price: dec(s.price_14, 14),
    price_14: s.price_14,
    rule: RULES[s.rule],
    late: s.late_from !== null,
    price_from: s.late_from,
    price_from_iso: iso(s.late_from),
    used: sv(JSON.parse(s.used)),
    rejected: sv(JSON.parse(s.rejected)),
    settled_at: s.settled_at,
    tx_hash: s.tx_hash,
    market_tx: s.market_tx,
    test,
  };
}

/** expiries that only have test series */
async function testExpiries(store: Store): Promise<Set<string>> {
  const rows = await store.all<{ underlying: number; expiry: number }>("SELECT underlying, expiry FROM series GROUP BY underlying, expiry HAVING MIN(test) = 1");
  return new Set(rows.map((r) => `${r.underlying}:${r.expiry}`));
}

async function seriesMap(store: Store, ids: number[]): Promise<Map<number, any>> {
  const m = new Map<number, any>();
  if (ids.length === 0) return m;
  const uniq = [...new Set(ids)];
  for (const s of await store.all<any>(`SELECT * FROM series WHERE id IN (${uniq.map(() => "?").join(",")})`, ...uniq)) m.set(s.id, s);
  return m;
}

/** Number from a COUNT/SUM cell (SQLite gives numbers, Postgres bigint/numeric may come as strings). */
const num = (v: unknown) => Number(v ?? 0);

export async function handle(ctx: Ctx, url: URL): Promise<Response> {
  const { store } = ctx;
  const q = url.searchParams;
  const includeTest = q.get("include_test") === "1";
  const testClause = includeTest ? "" : " AND test = 0";
  const parts = url.pathname.split("/").filter(Boolean);
  const limit = Math.min(Number(q.get("limit") ?? 200) || 200, 1000);

  switch (parts[0]) {
    case "health":
      return { status: 200, body: ctx.status() };

    case "series": {
      if (parts[1]) {
        const id = Number(parts[1]);
        if (!Number.isSafeInteger(id)) return { status: 400, body: { error: "bad series id" } };
        const s = await store.get("SELECT * FROM series WHERE id = ?", id);
        return s ? { status: 200, body: seriesOut(s) } : { status: 404, body: { error: "unknown series" } };
      }
      let sql = "SELECT * FROM series WHERE 1=1" + testClause;
      const p: any[] = [];
      const a = assetIdx(q.get("asset"));
      if (a !== null) (sql += " AND underlying = ?"), p.push(a);
      if (q.get("expiry")) (sql += " AND expiry = ?"), p.push(Number(q.get("expiry")) || 0);
      if (q.get("kind")) (sql += " AND kind = ?"), p.push(KIND.indexOf(q.get("kind") as any));
      if (q.get("status") === "live") (sql += " AND expiry > ?"), p.push(ctx.now());
      if (q.get("status") === "expired") (sql += " AND expiry <= ?"), p.push(ctx.now());
      sql += " ORDER BY expiry, underlying, kind, CAST(strike AS BIGINT) LIMIT ?";
      p.push(limit);
      return { status: 200, body: { series: (await store.all(sql, ...p)).map(seriesOut) } };
    }

    case "expiries": {
      const rows = await store.all<any>(
        `SELECT underlying, expiry, COUNT(*) AS n FROM series WHERE expiry > ?${testClause} GROUP BY underlying, expiry ORDER BY expiry, underlying`,
        ctx.now(),
      );
      return { status: 200, body: { expiries: rows.map((r) => ({ asset: ASSET[r.underlying], expiry: r.expiry, expiry_iso: iso(r.expiry), series: num(r.n) })) } };
    }

    case "positions": {
      let rows: any[];
      if (parts[1]) {
        rows = await store.all("SELECT * FROM positions WHERE id = ?", parts[1]);
        if (rows.length === 0) return { status: 404, body: { error: "unknown position" } };
      } else {
        let sql = "SELECT * FROM positions WHERE 1=1" + testClause;
        const p: any[] = [];
        const acct = q.get("account");
        if (acct) (sql += " AND (holder = ? OR writer = ?)"), p.push(acct, acct);
        if (q.get("status")) (sql += " AND status = ?"), p.push(q.get("status"));
        const a = assetIdx(q.get("asset"));
        if (a !== null) (sql += " AND underlying = ?"), p.push(a);
        sql += " ORDER BY idn DESC LIMIT ?";
        p.push(limit);
        rows = await store.all(sql, ...p);
      }
      const sm = await seriesMap(store, rows.flatMap((r) => [r.leg1, r.leg2].filter((x) => x !== null)));
      const pm = await payoutsOf(ctx, rows.map((r) => r.id));
      const out = rows.map((r) => positionOut(ctx, r, sm, pm));
      return { status: 200, body: parts[1] ? out[0] : { positions: out } };
    }

    case "settlements": {
      const tests = await testExpiries(store);
      if (parts[1] && parts[2]) {
        const a = assetIdx(parts[1]);
        const exp = Number(parts[2]);
        if (a === null || a < 0 || !Number.isSafeInteger(exp)) return { status: 400, body: { error: "use /settlements/:asset/:expiry" } };
        const s = await store.get<any>(`${SETTLEMENTS} WHERE underlying = ? AND expiry = ?`, a, exp);
        const fixings = (await store.all<any>("SELECT * FROM fixings WHERE underlying = ? AND expiry = ? ORDER BY recorded_at, source", a, exp)).map((f) => ({
          source: SOURCES[f.source], price: dec(f.price_14, 14), price_14: f.price_14, ts: f.ts, recorded_at: f.recorded_at, tx_hash: f.tx_hash,
        }));
        if (!s && fixings.length === 0) return { status: 404, body: { error: "no settlement or fixings" } };
        const payouts = (
          await store.all<any>(
            "SELECT p.* FROM payouts p JOIN positions x ON x.id = p.position_id WHERE x.underlying = ? AND x.expiry = ? ORDER BY CAST(p.position_id AS BIGINT)", a, exp)
        ).map((r) => payoutOut(ctx, r));
        return { status: 200, body: { settlement: s ? settlementOut(s, tests.has(`${a}:${exp}`)) : null, fixings, payouts } };
      }
      // test-mode expiries are dropped in SQL, before the LIMIT: filtering after it made ?limit=1 return []
      // whenever the latest settlements were test ones (same definition as testExpiries: every series is test)
      let sql = `${SETTLEMENTS} WHERE 1=1`;
      if (!includeTest)
        sql += " AND NOT EXISTS (SELECT 1 FROM series x WHERE x.underlying = settlements.underlying AND x.expiry = settlements.expiry GROUP BY x.underlying, x.expiry HAVING MIN(x.test) = 1)";
      const p: any[] = [];
      const a = assetIdx(q.get("asset"));
      if (a !== null) (sql += " AND underlying = ?"), p.push(a);
      sql += " ORDER BY expiry DESC, underlying LIMIT ?";
      p.push(limit);
      const out = (await store.all<any>(sql, ...p)).map((s) => settlementOut(s, tests.has(`${s.underlying}:${s.expiry}`)));
      return { status: 200, body: { settlements: out } };
    }

    case "tokens": {
      // /tokens[?holder=&asset=&status=live] · /tokens/:address · /tokens/:address/holders
      const legBalances = async (token: string) =>
        (await store.all<any>("SELECT holder, balance FROM token_balances WHERE token = ? AND balance <> '0'", token))
          .map((r) => ({ holder: r.holder, balance: dec(r.balance) }))
          .sort((a, b) => Number(b.balance) - Number(a.balance));
      const supply = async (token: string) =>
        (await store.all<any>("SELECT balance FROM token_balances WHERE token = ?", token)).reduce((s, r) => s + BigInt(r.balance), 0n);
      const settledSet = new Set((await store.all<any>("SELECT underlying, expiry FROM settlements")).map((r) => `${r.underlying}:${r.expiry}`));
      const out = async (t: any) => ({
        instrument: t.kind,
        instrument_key: t.instrument,
        legs: [t.leg1, t.leg2].filter((x) => x !== null).map(Number),
        asset: ASSET[t.underlying],
        expiry: num(t.expiry),
        expiry_iso: iso(t.expiry),
        long_token: t.long_token,
        short_token: t.short_token,
        long_supply: dec(await supply(t.long_token)),
        short_supply: dec(await supply(t.short_token)),
        pool_collateral: dec(t.collateral),
        settled: settledSet.has(`${t.underlying}:${t.expiry}`),
        created_at: t.created_at,
        tx_hash: t.tx_hash,
      });
      if (parts[1]) {
        const t = await store.get<any>("SELECT * FROM option_tokens WHERE long_token = ? OR short_token = ?", parts[1], parts[1]);
        if (!t) return { status: 404, body: { error: "unknown option token" } };
        const holders = { long: await legBalances(t.long_token), short: await legBalances(t.short_token) };
        if (parts[2] === "holders") return { status: 200, body: holders };
        const moves = (await store.all<any>(
          "SELECT * FROM token_moves WHERE token IN (?, ?) ORDER BY ledger DESC, event_id DESC LIMIT ?", t.long_token, t.short_token, limit,
        )).map((m) => ({
          token: m.token, leg: m.token === t.long_token ? "long" : "short", kind: m.kind, from: m.from_addr, to: m.to_addr,
          muxed_id: m.muxed_id, amount: dec(m.amount), at: m.at, tx_hash: m.tx_hash,
        }));
        const exits = (await store.all<any>("SELECT * FROM early_exits WHERE instrument = ? ORDER BY at DESC", t.instrument)).map(exitOut);
        const redemptions = (await store.all<any>("SELECT * FROM redemptions WHERE instrument = ? ORDER BY at DESC", t.instrument)).map(redeemOut);
        return { status: 200, body: { ...(await out(t)), holders, moves, early_exits: exits, redemptions } };
      }
      const holder = q.get("holder");
      let sql = "SELECT * FROM option_tokens WHERE 1=1";
      const p: any[] = [];
      const a = assetIdx(q.get("asset"));
      if (a !== null) (sql += " AND underlying = ?"), p.push(a);
      if (q.get("status") === "live") (sql += " AND expiry > ?"), p.push(ctx.now());
      if (holder) (sql += " AND (long_token IN (SELECT token FROM token_balances WHERE holder = ? AND balance <> '0') OR short_token IN (SELECT token FROM token_balances WHERE holder = ? AND balance <> '0'))"), p.push(holder, holder);
      sql += " ORDER BY expiry DESC, instrument LIMIT ?";
      p.push(limit);
      const rows = await store.all<any>(sql, ...p);
      const tokens = [];
      for (const t of rows) {
        const o: any = await out(t);
        if (holder) {
          const bal = async (tok: string) => (await store.get<any>("SELECT balance FROM token_balances WHERE token = ? AND holder = ?", tok, holder))?.balance ?? "0";
          o.balance = { long: dec(await bal(t.long_token)), short: dec(await bal(t.short_token)) };
        }
        tokens.push(o);
      }
      return { status: 200, body: { tokens } };
    }

    case "exits":
      return { status: 200, body: { early_exits: (await store.all<any>("SELECT * FROM early_exits ORDER BY at DESC LIMIT ?", limit)).map(exitOut) } };

    case "redemptions": {
      const h = q.get("holder");
      const rows = h
        ? await store.all<any>("SELECT * FROM redemptions WHERE holder = ? ORDER BY at DESC LIMIT ?", h, limit)
        : await store.all<any>("SELECT * FROM redemptions ORDER BY at DESC LIMIT ?", limit);
      return { status: 200, body: { redemptions: rows.map(redeemOut) } };
    }

    case "stats": {
      const open = await store.all<any>("SELECT * FROM positions WHERE status = 'open' AND test = 0");
      const oi: Record<string, bigint> = { XLM: 0n, BTC: 0n };
      const locked: Record<string, bigint> = {};
      let held = 0; // tokenised options still running: one per account holding LONG
      for (const p of open) {
        if (p.underlying !== null) oi[ASSET[p.underlying]] += BigInt(p.size);
        const t = tokenName(ctx, p.collateral_token);
        locked[t] = (locked[t] ?? 0n) + BigInt(p.collateral);
      }
      // tokenised instruments: open interest = LONG supply until settled; locked = pool collateral until redeemed
      const settledKeys = new Set((await store.all<any>("SELECT underlying, expiry FROM settlements")).map((r) => `${r.underlying}:${r.expiry}`));
      const testSeries = new Set((await store.all<any>("SELECT id FROM series WHERE test = 1")).map((r) => num(r.id)));
      for (const t of await store.all<any>("SELECT * FROM option_tokens")) {
        if (testSeries.has(num(t.leg1))) continue;
        const pos = await store.get<any>("SELECT collateral_token FROM positions WHERE leg1 = ? AND instrument = ? LIMIT 1", t.leg1, t.kind);
        if (pos && BigInt(t.collateral) > 0n) {
          const name = tokenName(ctx, pos.collateral_token);
          locked[name] = (locked[name] ?? 0n) + BigInt(t.collateral);
        }
        if (!settledKeys.has(`${t.underlying}:${t.expiry}`)) {
          const holders = (await store.all<any>("SELECT balance FROM token_balances WHERE token = ?", t.long_token)).map((r) => BigInt(r.balance)).filter((b) => b > 0n);
          const sup = holders.reduce((s2, b) => s2 + b, 0n);
          held += holders.length;
          oi[ASSET[t.underlying]] += sup;
        }
      }
      // headline fills, volume and traders count our makers only: a self-registered maker
      // trading with its own second account must not inflate them (reported apart below)
      const cfgAddrs = new Set((ctx.makersConfig?.() ?? []).map((c) => c.address));
      const outside = (await store.all<any>("SELECT maker, rfq_url FROM open_makers")).filter((r) => !cfgAddrs.has(r.maker))
        .map((r) => ({ maker: r.maker as string, hosted: openMakerLabel(r.maker, r.rfq_url, ctx.hosted?.base).hosted }));
      const selfReg = outside.filter((r) => !r.hosted && !ctx.hosted?.tests.has(r.maker)).map((r) => r.maker);
      const hosted = outside.filter((r) => r.hosted && !ctx.hosted?.tests.has(r.maker)).map((r) => r.maker);
      const [real, testTakers] = realTakers(ctx);
      const demo = [...(ctx.demoAccounts ?? [])];
      const isDemo = demo.length ? `taker IN (${demo.map(() => "?").join(",")})` : "1 = 0";
      const agg = async (of: string[], not = "") => (await store.get<any>(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN ${isDemo} THEN 1 ELSE 0 END), 0) AS demo, COALESCE(SUM(CAST(premium AS BIGINT)), 0) AS prem, COUNT(DISTINCT taker) AS traders FROM positions
         WHERE test = 0 AND ${real} AND ${not} (${of.length ? `maker IN (${of.map(() => "?").join(",")})` : "1 = 0"})`, ...demo, ...testTakers, ...of))!;
      const by = (r: any) => ({ agent_demo: num(r.demo), others: num(r.n) - num(r.demo) });
      const all = await agg(outside.map((r) => r.maker), "NOT");
      const apart = async (of: string[]) => {
        const r = await agg(of);
        return { makers: of.length, fills: num(r.n), fills_by: by(r), premium_volume_usdc: dec(BigInt(r.prem)), traders: num(r.traders) };
      };
      const settled = await store.all<any>("SELECT underlying, expiry FROM settlements");
      const tests = await testExpiries(store);
      const traders = { n: all.traders };
      const live = (await store.get<any>("SELECT COUNT(*) AS n FROM series WHERE test = 0 AND expiry > ?", ctx.now()))!;
      return {
        status: 200,
        body: {
          open_interest: Object.fromEntries(Object.entries(oi).map(([k, v]) => [k, dec(v)])),
          open_positions: open.length + held,
          locked_collateral: Object.fromEntries(Object.entries(locked).map(([k, v]) => [k, dec(v)])),
          fills: num(all.n),
          fills_by: by(all),
          premium_volume_usdc: dec(BigInt(all.prem)),
          traders: num(traders.n),
          self_registered_makers: await apart(selfReg),
          hosted_makers: await apart(hosted),
          settled_expiries: settled.filter((s) => !tests.has(`${s.underlying}:${s.expiry}`)).length,
          live_series: num(live.n),
          excludes_test_mode: true,
        },
      };
    }

    case "custodians": {
      // GET /custodians/:address/payouts: claim_to payouts received by one address, totals per client id
      if (!parts[1] || parts[2] !== "payouts") break;
      const addr = parts[1];
      const rows = await store.all<any>(
        `SELECT p.*, x.test AS test FROM payouts p JOIN positions x ON x.id = p.position_id WHERE p.owner = ?${includeTest ? "" : " AND x.test = 0"} ORDER BY p.paid_at, CAST(p.position_id AS BIGINT)`,
        addr,
      );
      const clients = new Map<string, { muxed_id: string | null; payout_to: string; positions: string[]; totals: Record<string, bigint> }>();
      const totals: Record<string, bigint> = {};
      for (const r of rows) {
        const k = r.muxed_id ?? "none";
        const c = clients.get(k) ?? { muxed_id: r.muxed_id as string | null, payout_to: r.payout_to as string, positions: [] as string[], totals: {} as Record<string, bigint> };
        const t = tokenName(ctx, r.token);
        c.positions.push(r.position_id);
        c.totals[t] = (c.totals[t] ?? 0n) + BigInt(r.amount);
        totals[t] = (totals[t] ?? 0n) + BigInt(r.amount);
        clients.set(k, c);
      }
      // option tokens: redemptions the address made to its own (muxed) address count the same way
      const reds = await store.all<any>(
        `SELECT r.* FROM redemptions r JOIN option_tokens t ON t.instrument = r.instrument JOIN series s ON s.id = t.leg1
          WHERE r.holder = ? AND r.to_vault = 0${includeTest ? "" : " AND s.test = 0"} ORDER BY r.at, r.event_id`, addr);
      for (const r of reds) {
        const k = r.muxed_id ?? "none";
        const c = clients.get(k) ?? { muxed_id: r.muxed_id as string | null, payout_to: r.muxed_id ? muxedStrkey(addr, r.muxed_id) : addr, positions: [] as string[], totals: {} as Record<string, bigint> };
        const t = tokenName(ctx, r.token);
        c.positions.push(`redeem:${r.instrument}`);
        c.totals[t] = (c.totals[t] ?? 0n) + BigInt(r.payout);
        totals[t] = (totals[t] ?? 0n) + BigInt(r.payout);
        clients.set(k, c);
      }
      const decs = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, dec(v)]));
      const byId = [...clients.values()].sort((x, y) => (x.muxed_id === null ? 1 : y.muxed_id === null ? -1 : BigInt(x.muxed_id) < BigInt(y.muxed_id) ? -1 : 1));
      return {
        status: 200,
        body: {
          custodian: addr,
          clients: byId.map((c) => ({ muxed_id: c.muxed_id, payout_to: c.payout_to, payouts: c.positions.length, positions: c.positions, totals: decs(c.totals) })),
          totals: decs(totals),
          payouts: rows.map((r) => ({ ...payoutOut(ctx, r), test: !!r.test })),
          redemptions: reds.map(redeemOut),
          excludes_test_mode: !includeTest,
        },
      };
    }

    case "makers": {
      // on-chain registry (maker events) joined with the off-chain config; a
      // configured maker is "verified" only if the contract holds an active key for it
      // Self-registered makers (join_as_maker) come from chain events only; their
      // URL is the maker's own claim, shown as-is and fetched only by the gateway's safeFetch.
      const chainRows = new Map((await store.all<any>("SELECT * FROM makers")).map((r) => [r.maker, r]));
      const openRows = new Map((await store.all<any>("SELECT * FROM open_makers")).map((r) => [r.maker, r]));
      const cfg = ctx.makersConfig?.() ?? [];
      const addrs = [...new Set([...cfg.map((c) => c.address), ...chainRows.keys(), ...openRows.keys()])];
      const [real, testTakers] = realTakers(ctx);
      const one = async (addr: string) => {
        const c = cfg.find((x) => x.address === addr);
        const onchain = chainRows.get(addr);
        const op = openRows.get(addr);
        const selfRegistered = !c && !!op;
        const label = selfRegistered ? openMakerLabel(addr, op.rfq_url, ctx.hosted?.base) : null;
        const vault = await store.all<any>("SELECT token, balance, updated_at FROM maker_balances WHERE maker = ? ORDER BY token", addr);
        const f = (await store.get<any>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(CAST(premium AS BIGINT)), 0) AS prem, MAX(opened_at) AS last FROM positions WHERE maker = ? AND test = 0 AND ${real}`, addr, ...testTakers))!;
        const open = (await store.get<any>("SELECT COUNT(*) AS n FROM positions WHERE maker = ? AND test = 0 AND status = 'open'", addr))!;
        const tests = (await store.get<any>(`SELECT COUNT(*) AS n FROM positions WHERE maker = ? AND NOT (test = 0 AND ${real})`, addr, ...testTakers))!;
        // options it wrote that are now tokens: it holds SHORT, backed by its share of the pool, until redeemed
        const shorts = (await store.all<any>(
          `SELECT t.leg1, t.kind, t.collateral, t.short_token, b.balance FROM option_tokens t JOIN token_balances b ON b.token = t.short_token
           JOIN series s ON s.id = t.leg1 WHERE b.holder = ? AND s.test = 0`, addr)).filter((r) => BigInt(r.balance) > 0n);
        const lockedBy: Record<string, bigint> = {};
        for (const r of shorts) {
          const supply = (await store.all<any>("SELECT balance FROM token_balances WHERE token = ?", r.short_token)).reduce((a, x) => a + BigInt(x.balance), 0n);
          const pos = await store.get<any>("SELECT collateral_token FROM positions WHERE leg1 = ? AND instrument = ? LIMIT 1", r.leg1, r.kind);
          if (pos) lockedBy[pos.collateral_token] = (lockedBy[pos.collateral_token] ?? 0n) + (BigInt(r.collateral) * BigInt(r.balance)) / supply;
        }
        const locked = await store.all<any>(
          "SELECT collateral_token, SUM(CAST(collateral AS BIGINT)) AS c FROM positions WHERE status = 'open' AND writer = ? GROUP BY collateral_token ORDER BY collateral_token", addr);
        for (const r of locked) lockedBy[r.collateral_token] = (lockedBy[r.collateral_token] ?? 0n) + BigInt(r.c);
        return {
          id: c?.id ?? (selfRegistered ? openMakerId(addr) : null),
          name: c?.name ?? label?.name ?? null,
          operator: c?.operator ?? label?.operator ?? null,
          address: addr,
          rfq_url: c?.rfq_url ?? (selfRegistered && num(op.active) ? op.rfq_url : null),
          enabled: c ? c.enabled !== false : selfRegistered && !!num(op.active),
          strategy: c?.strategy ?? null,
          self_registered: selfRegistered,
          hosted: !!label?.hosted,
          banned: !!op && !!num(op.banned),
          joined_at: op?.joined_at ?? null,
          on_chain: onchain ? { registered: true, active: !!num(onchain.active), pubkey: onchain.pubkey, updated_at: onchain.updated_at } : { registered: false },
          verified: !!num(onchain?.active) && (!!c || (selfRegistered && !!num(op.active))),
          vault: vault.map((b) => ({ token: tokenName(ctx, b.token), balance: dec(b.balance), updated_at: b.updated_at })),
          locked_as_writer: Object.entries(lockedBy).sort().map(([t, c]) => ({ token: tokenName(ctx, t), amount: dec(c) })),
          fills: num(f.n),
          open_positions: num(open.n) + shorts.length,
          premium_volume_usdc: dec(BigInt(f.prem)),
          last_fill_at: f.last ?? null,
          test_fills_excluded: num(tests.n),
        };
      };
      if (parts[1]) {
        const byOpenId = [...openRows.keys()].find((a) => openMakerId(a) === parts[1]);
        if (!addrs.includes(parts[1]) && !cfg.some((c) => c.id === parts[1]) && !byOpenId) return { status: 404, body: { error: "unknown maker" } };
        return { status: 200, body: await one(cfg.find((c) => c.id === parts[1])?.address ?? byOpenId ?? parts[1]) };
      }
      const order = (a: string) => { const i = cfg.findIndex((c) => c.address === a); return i < 0 ? 1e9 : i; };
      if (parts[1] === undefined && q.get("open") === "1") {
        // the gateway's discovery list: active self-registered makers only
        // with each maker's free vault from maker_funds events (the gateway orders its
        // on-chain reads by it, then ranks on what the contract returns), richest first
        const open = [...openRows.values()].filter((r) => num(r.active) && !cfg.some((c) => c.address === r.maker));
        const bal = new Map<string, bigint>();
        for (const b of await store.all<any>("SELECT maker, token, balance FROM maker_balances WHERE token IN (?, ?)", ctx.usdc, ctx.xlm)) bal.set(`${b.maker}:${b.token}`, BigInt(b.balance));
        const v = (m: string, t: string) => bal.get(`${m}:${t}`) ?? 0n;
        open.sort((a, b) => (v(b.maker, ctx.usdc) > v(a.maker, ctx.usdc) ? 1 : v(b.maker, ctx.usdc) < v(a.maker, ctx.usdc) ? -1 : a.maker < b.maker ? -1 : 1));
        return { status: 200, body: { makers: open.map((r) => ({ id: openMakerId(r.maker), name: openMakerLabel(r.maker, r.rfq_url, ctx.hosted?.base).name, address: r.maker, pubkey: r.pubkey, rfq_url: r.rfq_url, joined_at: r.joined_at, updated_at: r.updated_at, vault_usdc: dec(v(r.maker, ctx.usdc)), vault_xlm: dec(v(r.maker, ctx.xlm)) })) } };
      }
      const makers = [];
      for (const a of addrs.sort((x, y) => order(x) - order(y))) makers.push(await one(a));
      return { status: 200, body: { makers, excludes_test_mode: true } };
    }

    case "quoter": {
      if (parts[1] !== "inventory") break;
      const maker = q.get("maker") ?? ctx.maker;
      const balances = await store.all<any>("SELECT token, balance, updated_at FROM maker_balances WHERE maker = ? ORDER BY token", maker);
      // net exposure per series from the maker's open positions (+ long, - short), test mode included
      // only on request since the quoter must also respect test-series risk
      const rows = await store.all<any>(`SELECT * FROM positions WHERE status = 'open' AND (maker = ?)${testClause} ORDER BY idn`, maker);
      const net = new Map<number, bigint>();
      const add = (id: number, v: bigint) => net.set(id, (net.get(id) ?? 0n) + v);
      for (const p of rows) {
        const sign = p.holder === maker ? 1n : -1n;
        const size = BigInt(p.size);
        if (p.instrument === "Put" || p.instrument === "CoveredCall") add(p.leg1, sign * size);
        else if (p.instrument === "CallSpread") add(p.leg1, sign * size), add(p.leg2, -sign * size); // long K1 call, short K2 call
        else if (p.instrument === "PutSpread") add(p.leg2, sign * size), add(p.leg1, -sign * size); // long K2 put, short K1 put
      }
      // tokenised instruments: the maker's exposure is its LONG minus SHORT token balance (its own
      // positions turn 'tokenized' and drop out above, so nothing is counted twice)
      const nowSec = ctx.now();
      const toks = await store.all<any>(
        `SELECT t.kind, t.leg1, t.leg2, COALESCE(bl.balance, '0') AS lb, COALESCE(bs.balance, '0') AS sb
           FROM option_tokens t JOIN series s ON s.id = t.leg1
           LEFT JOIN token_balances bl ON bl.token = t.long_token AND bl.holder = ?
           LEFT JOIN token_balances bs ON bs.token = t.short_token AND bs.holder = ?
          WHERE t.expiry > ?${includeTest ? "" : " AND s.test = 0"}`, maker, maker, nowSec);
      for (const t of toks) {
        const v = BigInt(t.lb) - BigInt(t.sb);
        if (v === 0n) continue;
        if (t.kind === "Put" || t.kind === "CoveredCall") add(t.leg1, v);
        else if (t.kind === "CallSpread") add(t.leg1, v), add(t.leg2, -v);
        else if (t.kind === "PutSpread") add(t.leg2, v), add(t.leg1, -v);
      }
      const sm = await seriesMap(store, [...net.keys()]);
      const lockedRows = await store.all<any>(
        `SELECT collateral_token, SUM(CAST(collateral AS BIGINT)) AS c FROM positions WHERE status = 'open' AND writer = ?${testClause} GROUP BY collateral_token ORDER BY collateral_token`, maker);
      return {
        status: 200,
        body: {
          maker,
          vault: balances.map((b) => ({ token: tokenName(ctx, b.token), balance: dec(b.balance), updated_at: b.updated_at })),
          locked_as_writer: lockedRows.map((r) => ({ token: tokenName(ctx, r.collateral_token), amount: dec(BigInt(r.c)) })),
          net: [...net.entries()].filter(([, v]) => v !== 0n).map(([id, v]) => ({ series: sm.has(id) ? seriesOut(sm.get(id)) : { id }, net_size: dec(v) })),
        },
      };
    }
  }
  return { status: 404, body: { error: "not found", endpoints: ["/health", "/series", "/series/:id", "/expiries", "/positions", "/positions/:id", "/settlements", "/settlements/:asset/:expiry", "/stats", "/makers", "/makers/:id", "/custodians/:address/payouts", "/quoter/inventory"] } };
}
