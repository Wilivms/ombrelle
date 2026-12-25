/** Live data: everything the pages show, read from the gateway and refreshed every 30 s. */
import { get } from "./api.ts";
import { CUSTODIAN_ACCOUNT, DEMO_ACCOUNT } from "./config.ts";
import type { Asset } from "./format.ts";
import { MAKERS, openMakerName, payoffAt, readPositions, soldBack, type Position, type Series } from "./options.ts";

export interface Fixing {
  asset: Asset;
  expiry: number;
  price: number;
  rule: string;
  /** settled at least 48 h after its expiry, on Chainlink's own price history */
  late: boolean;
  sources: { source: string; price: number }[];
  rejected: number;
  settledAt: number;
  tx: string;
}
export interface Fill {
  id: string;
  asset: Asset;
  instrument: string;
  strikes: number[];
  expiry: number;
  size: number;
  premium: number;
  maker: string;
  status: string;
  payout: number;
  tx: string;
}
export interface Policy {
  id: string;
  account: string;
  status: string;
  sentence: string;
  asset: Asset;
  size: number;
  end: number;
  budget: number;
  /** a fixed floor has one budget for its whole life; weekly calls have one per week */
  budgetKind: "total" | "weekly";
  /** USD per unit, null without a put */
  floor: number | null;
  rules: { market: number; usdc: number; xlm: number };
  lastDecision: { kind: string; reason: string } | null;
}

export const live = {
  loaded: false,
  updatedAt: 0,
  spot: { XLM: 0, BTC: 0 } as Record<Asset, number>,
  series: [] as Series[],
  makersOnline: "",
  makerNames: new Map<string, string>(),
  stats: null as any,
  fixings: [] as Fixing[],
  fills: [] as Fill[],
  policies: [] as Policy[],
  /** null until read */
  demo: null as Position[] | null,
  calibration: null as any,
  custodian: [] as { client: string; address: string; payouts: number; total: number }[],
};

const listeners = new Set<() => void>();
export const onUpdate = (fn: () => void) => void listeners.add(fn);
const announce = () => listeners.forEach((fn) => fn());

const makerName = (address: string) => live.makerNames.get(address) ?? openMakerName(address);

async function loadPrices() {
  const asked = MAKERS.flatMap((m, i) =>
    (["XLM", "BTC"] as const).map(async (asset) => ({
      i,
      asset,
      surface: await get(`/api/makers/${m.id}/surface?asset=${asset}`).catch(() => null),
    })),
  );
  const byId = new Map<number, Series>();
  for (const { i, asset, surface } of await Promise.all(asked)) {
    if (!surface) continue; // that maker is offline: the others still quote
    live.spot[asset] = Number(surface.spot);
    for (const s of surface.series) {
      let row = byId.get(s.series);
      if (!row) {
        row = {
          id: s.series,
          asset,
          kind: s.kind,
          strike: Number(s.strike),
          expiry: s.expiry,
          delta: s.delta,
          vol: s.vol,
          quotes: MAKERS.map(() => ({ bid: 0, ask: 0 })),
        };
        byId.set(s.series, row);
      }
      row.quotes[i] = { bid: Number(s.bid ?? 0), ask: Number(s.ask ?? 0) };
    }
  }
  if (!byId.size) throw new Error("No maker is quoting right now.");
  live.series = [...byId.values()];
}

/** Early exits, kept from the last good answer: without them a trade sold back would look open. */
let earlyExits: any[] = [];

async function loadLedger() {
  const [status, stats, settlements, positions, exits] = await Promise.all([
    get("/api/status"),
    get("/api/indexer/stats"),
    get("/api/indexer/settlements?limit=60"),
    get("/api/indexer/positions?limit=200"),
    get("/api/indexer/exits?limit=1000").catch(() => null),
  ]);
  live.makersOnline = status.makers_online;
  for (const m of status.makers)
    live.makerNames.set(m.address, MAKERS.find((x) => x.id === m.id)?.name ?? openMakerName(m.address));
  live.stats = stats;
  live.fixings = settlements.settlements.map((s: any): Fixing => ({
    asset: s.asset,
    expiry: s.expiry,
    price: Number(s.price),
    rule: s.rule,
    late: !!s.late,
    sources: s.used.map((u: any) => ({ source: u.source, price: Number(u.price) })),
    rejected: s.rejected.length,
    settledAt: Date.parse(s.settled_at) / 1000,
    tx: s.tx_hash,
  }));
  if (exits) earlyExits = exits.early_exits;
  const sold = soldBack(positions.positions, earlyExits);
  const fixing = new Map(live.fixings.map((f) => [`${f.asset}:${f.expiry}`, f.price]));
  const payout = (p: any) => {
    if (p.instrument === "CoveredCall") return 0;
    const at = fixing.get(`${p.asset}:${p.expiry}`);
    if (p.status !== "tokenized" || at === undefined) return Number(p.holder_payout ?? 0);
    return payoffAt(
      p.instrument,
      p.legs.map((l: any) => Number(l.strike)),
      Number(p.size),
      at,
    );
  };
  live.fills = positions.positions.map((p: any): Fill => ({
    id: p.id,
    asset: p.asset,
    instrument: p.instrument,
    strikes: p.legs.map((l: any) => Number(l.strike)),
    expiry: p.expiry,
    size: Number(p.size),
    premium: Number(p.premium),
    maker: makerName(p.maker),
    status: sold.has(p.id) ? "sold" : p.status,
    payout: payout(p),
    tx: p.open_tx,
  }));
}

/** One account's positions, from the indexer. Rejects if a part is missing: without the exits, a sale would read as a total loss. */
export async function loadPositions(account: string): Promise<Position[]> {
  const [p, t, r, x] = await Promise.all([
    get(`/api/indexer/positions?account=${account}&limit=200`),
    get(`/api/indexer/tokens?holder=${account}`).catch(() => ({ tokens: null })),
    get(`/api/indexer/redemptions?holder=${account}`),
    get("/api/indexer/exits?limit=1000"),
  ]);
  const fixings = new Map(live.fixings.map((f) => [`${f.asset}:${f.expiry}`, f.price]));
  return readPositions(
    account,
    { positions: p.positions, tokens: t.tokens, redemptions: r.redemptions, exits: x.early_exits, fixings },
    makerName,
  );
}

export async function loadPolicies(account: string): Promise<Policy[]> {
  const { policies } = await get(`/api/agent/policies?account=${account}`);
  const running = policies.filter((p: any) => p.status === "active" || p.status === "paused");
  return Promise.all(
    running.map(async (p: any): Promise<Policy> => {
      const log = await get(`/api/agent/policies/${p.id}/decisions?limit=1`).catch(() => null);
      return {
        id: p.id,
        account: p.account,
        status: p.status,
        sentence: p.sentence,
        asset: p.asset,
        size: Number(p.size),
        end: p.end,
        budget: Number(p.max_premium_total ?? p.max_premium_per_week),
        budgetKind: p.budget_kind,
        floor: p.floor_usd == null ? null : Number(p.floor_usd),
        rules: p.rules,
        lastDecision: log?.decisions?.[0] ?? null,
      };
    }),
  );
}

async function loadSlow() {
  const [policies, demo, calibration, custodian] = await Promise.all([
    loadPolicies(DEMO_ACCOUNT).catch(() => live.policies),
    loadPositions(DEMO_ACCOUNT).catch(() => live.demo),
    get("/api/calibration").catch(() => live.calibration),
    get(`/api/indexer/custodians/${CUSTODIAN_ACCOUNT}/payouts?include_test=1`).catch(() => null),
  ]);
  Object.assign(live, { policies, demo, calibration });
  if (custodian) live.custodian = clientTotals(custodian);
}

/** Payouts of the demo custodian, one row per client (muxed id). */
const clientTotals = (c: any): typeof live.custodian =>
  c.clients.map((x: any) => ({
    client: x.muxed_id,
    address: x.payout_to,
    payouts: x.payouts,
    total: Number(x.totals.USDC ?? 0),
  }));

/** First load, then again every 30 s while the tab is visible. Rejects only if the first load fails. */
export async function start() {
  await Promise.all([loadPrices(), loadLedger()]);
  Object.assign(live, { loaded: true, updatedAt: Date.now() });
  void loadSlow().then(announce);
  let round = 0;
  let busy = false;
  const update = async () => {
    if (document.hidden || busy) return;
    busy = true;
    round++;
    // prices every 30 s, the rest every 2 min
    const ok = await Promise.all([loadPrices(), ...(round % 4 ? [] : [loadLedger().then(loadSlow)])]).then(
      () => true,
      () => false,
    );
    busy = false;
    if (ok) live.updatedAt = Date.now();
    announce();
  };
  setInterval(update, 30_000);
  document.addEventListener("visibilitychange", () => Date.now() - live.updatedAt > 30_000 && void update());
}
