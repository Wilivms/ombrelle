// Read API for the front end and the quoter. Shapes are documented in
// docs/api.md; the front is built from them, so change both together.
//
// Conventions: amounts and prices are decimal strings (7 dp, the on-chain
// precision; oracle prices 14 dp in *_14 fields too), times are unix seconds
// plus ISO strings, assets are "XLM" | "BTC". Test-mode series and anything
// attached to them are excluded unless ?include_test=1.
import type { Store } from "./store.ts";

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
  explorer: string;
  status: () => Record<string, unknown>;
}
export interface Response {
  status: number;
  body: unknown;
}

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

function positionOut(ctx: Ctx, p: any, series: Map<number, any>) {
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
    taker_side: p.side === 0 ? "buy" : "sell",
    collateral: dec(p.collateral),
    collateral_token: tokenName(ctx, p.collateral_token),
    status: p.status, // open | claimed
    holder_payout: dec(p.holder_payout),
    writer_payout: dec(p.writer_payout),
    payout_token: tokenName(ctx, p.collateral_token),
    opened_at: p.opened_at,
    open_tx: p.open_tx,
    claimed_at: p.claimed_at,
    claim_tx: p.claim_tx,
    ...payoutFields(ctx, p.id),
    test: !!p.test,
  };
}

/** claim_to (CAP-84) payouts of a position: the owner's payout sent to its own (muxed) address. */
function payoutRows(ctx: Ctx, positionId: string) {
  return ctx.store.all<any>("SELECT * FROM payouts WHERE position_id = ? ORDER BY owner", positionId).map((r) => payoutOut(ctx, r));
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
function payoutFields(ctx: Ctx, positionId: string) {
  const rows = payoutRows(ctx, positionId);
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
    used: sv(JSON.parse(s.used)),
    rejected: sv(JSON.parse(s.rejected)),
    settled_at: s.settled_at,
    tx_hash: s.tx_hash,
    market_tx: s.market_tx,
    test,
  };
}

/** expiries that only have test series */
function testExpiries(store: Store): Set<string> {
  const rows = store.all<{ underlying: number; expiry: number }>("SELECT underlying, expiry FROM series GROUP BY underlying, expiry HAVING MIN(test) = 1");
  return new Set(rows.map((r) => `${r.underlying}:${r.expiry}`));
}

function seriesMap(store: Store, ids: number[]): Map<number, any> {
  const m = new Map<number, any>();
  if (ids.length === 0) return m;
  const uniq = [...new Set(ids)];
  for (const s of store.all(`SELECT * FROM series WHERE id IN (${uniq.map(() => "?").join(",")})`, ...uniq)) m.set((s as any).id, s);
  return m;
}

export function handle(ctx: Ctx, url: URL): Response {
  const { store } = ctx;
  const q = url.searchParams;
  const includeTest = q.get("include_test") === "1";
  const testClause = includeTest ? "" : " AND test = 0";
  const parts = url.pathname.split("/").filter(Boolean);
  const limit = Math.min(Number(q.get("limit") ?? 200), 1000);

  switch (parts[0]) {
    case "health":
      return { status: 200, body: ctx.status() };

    case "series": {
      if (parts[1]) {
        const s = store.get("SELECT * FROM series WHERE id = ?", Number(parts[1]));
        return s ? { status: 200, body: seriesOut(s) } : { status: 404, body: { error: "unknown series" } };
      }
      let sql = "SELECT * FROM series WHERE 1=1" + testClause;
      const p: any[] = [];
      const a = assetIdx(q.get("asset"));
      if (a !== null) (sql += " AND underlying = ?"), p.push(a);
      if (q.get("expiry")) (sql += " AND expiry = ?"), p.push(Number(q.get("expiry")));
      if (q.get("kind")) (sql += " AND kind = ?"), p.push(KIND.indexOf(q.get("kind") as any));
      if (q.get("status") === "live") (sql += " AND expiry > ?"), p.push(ctx.now());
      if (q.get("status") === "expired") (sql += " AND expiry <= ?"), p.push(ctx.now());
      sql += " ORDER BY expiry, underlying, kind, CAST(strike AS INTEGER) LIMIT ?";
      p.push(limit);
      return { status: 200, body: { series: store.all(sql, ...p).map(seriesOut) } };
    }

    case "expiries": {
      const rows = store.all<any>(
        `SELECT underlying, expiry, COUNT(*) AS n FROM series WHERE expiry > ?${testClause} GROUP BY underlying, expiry ORDER BY expiry, underlying`,
        ctx.now(),
      );
      return { status: 200, body: { expiries: rows.map((r) => ({ asset: ASSET[r.underlying], expiry: r.expiry, expiry_iso: iso(r.expiry), series: r.n })) } };
    }

    case "positions": {
      let rows: any[];
      if (parts[1]) {
        rows = store.all("SELECT * FROM positions WHERE id = ?", parts[1]);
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
        rows = store.all(sql, ...p);
      }
      const sm = seriesMap(store, rows.flatMap((r) => [r.leg1, r.leg2].filter((x) => x !== null)));
      const out = rows.map((r) => positionOut(ctx, r, sm));
      return { status: 200, body: parts[1] ? out[0] : { positions: out } };
    }

    case "settlements": {
      const tests = testExpiries(store);
      if (parts[1] && parts[2]) {
        const a = assetIdx(parts[1]);
        const s = store.get<any>("SELECT * FROM settlements WHERE underlying = ? AND expiry = ?", a, Number(parts[2]));
        const fixings = store
          .all<any>("SELECT * FROM fixings WHERE underlying = ? AND expiry = ? ORDER BY recorded_at, source", a, Number(parts[2]))
          .map((f) => ({ source: SOURCES[f.source], price: dec(f.price_14, 14), price_14: f.price_14, ts: f.ts, recorded_at: f.recorded_at, tx_hash: f.tx_hash }));
        if (!s && fixings.length === 0) return { status: 404, body: { error: "no settlement or fixings" } };
        const payouts = store
          .all<any>("SELECT p.* FROM payouts p JOIN positions x ON x.id = p.position_id WHERE x.underlying = ? AND x.expiry = ? ORDER BY CAST(p.position_id AS INTEGER)", a, Number(parts[2]))
          .map((r) => payoutOut(ctx, r));
        return { status: 200, body: { settlement: s ? settlementOut(s, tests.has(`${a}:${parts[2]}`)) : null, fixings, payouts } };
      }
      let sql = "SELECT * FROM settlements WHERE 1=1";
      const p: any[] = [];
      const a = assetIdx(q.get("asset"));
      if (a !== null) (sql += " AND underlying = ?"), p.push(a);
      sql += " ORDER BY expiry DESC LIMIT ?";
      p.push(limit);
      const out = store
        .all<any>(sql, ...p)
        .map((s) => settlementOut(s, tests.has(`${s.underlying}:${s.expiry}`)))
        .filter((s) => includeTest || !s.test);
      return { status: 200, body: { settlements: out } };
    }

    case "stats": {
      const open = store.all<any>("SELECT * FROM positions WHERE status = 'open' AND test = 0");
      const oi: Record<string, bigint> = { XLM: 0n, BTC: 0n };
      const locked: Record<string, bigint> = {};
      for (const p of open) {
        if (p.underlying !== null) oi[ASSET[p.underlying]] += BigInt(p.size);
        const t = tokenName(ctx, p.collateral_token);
        locked[t] = (locked[t] ?? 0n) + BigInt(p.collateral);
      }
      const all = store.get<any>("SELECT COUNT(*) AS n, COALESCE(SUM(CAST(premium AS INTEGER)), 0) AS prem FROM positions WHERE test = 0")!;
      const settled = store.all<any>("SELECT underlying, expiry FROM settlements");
      const tests = testExpiries(store);
      const traders = store.get<any>("SELECT COUNT(DISTINCT taker) AS n FROM positions WHERE test = 0")!;
      return {
        status: 200,
        body: {
          open_interest: Object.fromEntries(Object.entries(oi).map(([k, v]) => [k, dec(v)])),
          open_positions: open.length,
          locked_collateral: Object.fromEntries(Object.entries(locked).map(([k, v]) => [k, dec(v)])),
          fills: all.n,
          premium_volume_usdc: dec(BigInt(all.prem)),
          traders: traders.n,
          settled_expiries: settled.filter((s) => !tests.has(`${s.underlying}:${s.expiry}`)).length,
          live_series: store.get<any>("SELECT COUNT(*) AS n FROM series WHERE test = 0 AND expiry > ?", ctx.now())!.n,
          excludes_test_mode: true,
        },
      };
    }

    case "custodians": {
      // GET /custodians/:address/payouts: claim_to payouts received by one address, totals per client id
      if (!parts[1] || parts[2] !== "payouts") break;
      const addr = parts[1];
      const rows = store.all<any>(
        `SELECT p.*, x.test AS test FROM payouts p JOIN positions x ON x.id = p.position_id WHERE p.owner = ?${includeTest ? "" : " AND x.test = 0"} ORDER BY p.paid_at, CAST(p.position_id AS INTEGER)`,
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
      const decs = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, dec(v)]));
      const byId = [...clients.values()].sort((x, y) => (x.muxed_id === null ? 1 : y.muxed_id === null ? -1 : BigInt(x.muxed_id) < BigInt(y.muxed_id) ? -1 : 1));
      return {
        status: 200,
        body: {
          custodian: addr,
          clients: byId.map((c) => ({ muxed_id: c.muxed_id, payout_to: c.payout_to, payouts: c.positions.length, positions: c.positions, totals: decs(c.totals) })),
          totals: decs(totals),
          payouts: rows.map((r) => ({ ...payoutOut(ctx, r), test: !!r.test })),
          excludes_test_mode: !includeTest,
        },
      };
    }

    case "makers": {
      // on-chain registry (maker events) joined with the off-chain config; a
      // configured maker is "verified" only if the contract holds an active key for it
      const chainRows = new Map(store.all<any>("SELECT * FROM makers").map((r) => [r.maker, r]));
      const cfg = ctx.makersConfig?.() ?? [];
      const addrs = [...new Set([...cfg.map((c) => c.address), ...chainRows.keys()])];
      const one = (addr: string) => {
        const c = cfg.find((x) => x.address === addr);
        const onchain = chainRows.get(addr);
        const vault = store.all<any>("SELECT token, balance, updated_at FROM maker_balances WHERE maker = ? ORDER BY token", addr);
        const f = store.get<any>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(CAST(premium AS INTEGER)), 0) AS prem, MAX(opened_at) AS last FROM positions WHERE maker = ? AND test = 0`, addr)!;
        const open = store.get<any>("SELECT COUNT(*) AS n FROM positions WHERE maker = ? AND test = 0 AND status = 'open'", addr)!;
        const tests = store.get<any>("SELECT COUNT(*) AS n FROM positions WHERE maker = ? AND test = 1", addr)!;
        const locked = store.all<any>(
          "SELECT collateral_token, SUM(CAST(collateral AS INTEGER)) AS c FROM positions WHERE status = 'open' AND writer = ? GROUP BY collateral_token", addr);
        return {
          id: c?.id ?? null,
          name: c?.name ?? null,
          operator: c?.operator ?? null,
          address: addr,
          rfq_url: c?.rfq_url ?? null,
          enabled: c ? c.enabled !== false : false,
          strategy: c?.strategy ?? null,
          on_chain: onchain ? { registered: true, active: !!onchain.active, pubkey: onchain.pubkey, updated_at: onchain.updated_at } : { registered: false },
          verified: !!onchain?.active && !!c,
          vault: vault.map((b) => ({ token: tokenName(ctx, b.token), balance: dec(b.balance), updated_at: b.updated_at })),
          locked_as_writer: locked.map((r) => ({ token: tokenName(ctx, r.collateral_token), amount: dec(BigInt(r.c)) })),
          fills: f.n,
          open_positions: open.n,
          premium_volume_usdc: dec(BigInt(f.prem)),
          last_fill_at: f.last ?? null,
          test_fills_excluded: tests.n,
        };
      };
      if (parts[1]) {
        if (!addrs.includes(parts[1]) && !cfg.some((c) => c.id === parts[1])) return { status: 404, body: { error: "unknown maker" } };
        return { status: 200, body: one(cfg.find((c) => c.id === parts[1])?.address ?? parts[1]) };
      }
      const order = (a: string) => { const i = cfg.findIndex((c) => c.address === a); return i < 0 ? 1e9 : i; };
      return { status: 200, body: { makers: addrs.sort((a, b) => order(a) - order(b)).map(one), excludes_test_mode: true } };
    }

    case "quoter": {
      if (parts[1] !== "inventory") break;
      const maker = q.get("maker") ?? ctx.maker;
      const balances = store.all<any>("SELECT token, balance, updated_at FROM maker_balances WHERE maker = ?", maker);
      // net exposure per series from the maker's open positions (+ long, - short), test mode included
      // only on request since the quoter must also respect test-series risk
      const rows = store.all<any>(`SELECT * FROM positions WHERE status = 'open' AND (maker = ?)${testClause}`, maker);
      const net = new Map<number, bigint>();
      const add = (id: number, v: bigint) => net.set(id, (net.get(id) ?? 0n) + v);
      for (const p of rows) {
        const sign = p.holder === maker ? 1n : -1n;
        const size = BigInt(p.size);
        if (p.instrument === "Put" || p.instrument === "CoveredCall") add(p.leg1, sign * size);
        else if (p.instrument === "CallSpread") add(p.leg1, sign * size), add(p.leg2, -sign * size); // long K1 call, short K2 call
        else if (p.instrument === "PutSpread") add(p.leg2, sign * size), add(p.leg1, -sign * size); // long K2 put, short K1 put
      }
      const sm = seriesMap(store, [...net.keys()]);
      const lockedRows = store.all<any>(`SELECT collateral_token, SUM(CAST(collateral AS INTEGER)) AS c FROM positions WHERE status = 'open' AND writer = ?${testClause} GROUP BY collateral_token`, maker);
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
