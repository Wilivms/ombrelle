// Pricing calibration report: how the makers' prices compared with what
// actually happened. Everything is recomputed from data anyone can fetch:
// fills and settlements (chain, through the indexer), the RFQ log (gateway)
// and the agent's RFQ records, public CEX candles (Kraken), Deribit marks (the
// reference maker's SVI fit), and the Noether hedge account (Horizon + chain).
//
// Used by scripts/calibration.ts (docs/calibration.md + docs/data/calibration.json)
// and by the gateway (GET /api/calibration).
export const YEAR = 365 * 86_400;
export type Asset = "XLM" | "BTC";

// ------------------------------------------------------------------ Black-76 (forward = spot, r = 0: USDC, days)
const SQRT2 = Math.SQRT2;
/** standard normal CDF (erf from Abramowitz & Stegun 7.1.26, |error| < 1.5e-7) */
export function ncdf(x: number): number {
  const z = Math.abs(x) / SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}
export function b76(kind: "call" | "put", F: number, K: number, T: number, vol: number): number {
  if (T <= 0 || vol <= 0) return Math.max(0, kind === "call" ? F - K : K - F);
  const s = vol * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  return kind === "call" ? F * ncdf(d1) - K * ncdf(d2) : K * ncdf(-d2) - F * ncdf(-d1);
}

export interface Instrument {
  type: "Put" | "CoveredCall" | "CallSpread" | "PutSpread";
  strikes: number[]; // ascending
}
/** model value per unit of underlying, in USDC */
export function instrumentValue(i: Instrument, S: number, T: number, vol: number): number {
  const [k1, k2] = i.strikes;
  switch (i.type) {
    case "Put":
      return b76("put", S, k1, T, vol);
    case "CoveredCall":
      return b76("call", S, k1, T, vol);
    case "CallSpread":
      return b76("call", S, k1, T, vol) - b76("call", S, k2, T, vol);
    case "PutSpread":
      return b76("put", S, k2, T, vol) - b76("put", S, k1, T, vol);
  }
}
/** payoff per unit at settlement price S, in USDC */
export function payoff(i: Instrument, S: number): number {
  const [k1, k2] = i.strikes;
  switch (i.type) {
    case "Put":
      return Math.max(0, k1 - S);
    case "CoveredCall":
      return Math.max(0, S - k1);
    case "CallSpread":
      return Math.min(Math.max(0, S - k1), k2 - k1);
    case "PutSpread":
      return Math.min(Math.max(0, k2 - S), k2 - k1);
  }
}
/** the single flat vol that reproduces `unitPremium` (bisection), or null with the reason */
export function impliedVol(i: Instrument, S: number, T: number, unitPremium: number): { vol: number | null; note?: string } {
  const lo = instrumentValue(i, S, T, 0.005);
  const hi = instrumentValue(i, S, T, 5);
  if (!(T > 0)) return { vol: null, note: "no time to expiry" };
  // spreads are not monotone in vol in general: only invert where they are on [lo, hi]
  if (unitPremium <= lo + 1e-12) return { vol: null, note: "premium at or below the zero-vol value" };
  if (unitPremium >= hi) return { vol: null, note: "premium above the 500 % vol value" };
  let a = 0.005;
  let b = 5;
  for (let n = 0; n < 100; n++) {
    const m = (a + b) / 2;
    if (instrumentValue(i, S, T, m) < unitPremium) a = m;
    else b = m;
  }
  return { vol: (a + b) / 2 };
}

// ------------------------------------------------------------------ candles
export interface Candle {
  t: number; // close time, unix seconds
  c: number; // close
}
/** last close at or before t (null if t is before the first candle or > 2 intervals after the last) */
export function spotAt(cs: Candle[], t: number, maxGap = 3600): number | null {
  let lo = 0;
  let hi = cs.length - 1;
  if (hi < 0 || t < cs[0].t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cs[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return t - cs[lo].t <= maxGap ? cs[lo].c : null;
}
/** annualised realised vol of close-to-close log returns over (a, b]; null with < 8 returns or a hole > 1 h */
export function realisedVol(cs: Candle[], a: number, b: number): { vol: number | null; n: number } {
  const xs = cs.filter((x) => x.t >= a && x.t <= b);
  if (xs.length < 9) return { vol: null, n: Math.max(0, xs.length - 1) };
  let ss = 0;
  for (let k = 1; k < xs.length; k++) {
    if (xs[k].t - xs[k - 1].t > 3600) return { vol: null, n: k };
    const r = Math.log(xs[k].c / xs[k - 1].c);
    ss += r * r;
  }
  const span = xs.at(-1)!.t - xs[0].t;
  return { vol: Math.sqrt((ss * YEAR) / span), n: xs.length - 1 };
}
/** merge candle lists by close time (newer values win), sorted */
export function mergeCandles(...lists: Candle[][]): Candle[] {
  const m = new Map<number, number>();
  for (const l of lists) for (const x of l) m.set(x.t, x.c);
  return [...m.entries()].sort((p, q) => p[0] - q[0]).map(([t, c]) => ({ t, c }));
}

// ------------------------------------------------------------------ report
export interface RfqObs {
  source: "gateway" | "agent";
  ts: number;
  winner: string | null; // maker id
  quotes: { maker: string; premium: number }[]; // maker ids, valid quotes only
}
export interface CalInputs {
  now: number;
  positions: any[]; // indexer /positions rows (test mode excluded)
  settlements: any[]; // indexer /settlements rows
  makers: { id: string; name: string; address: string }[];
  candles: Record<Asset, Candle[]>;
  rfqs: RfqObs[];
  svi: { asof: number | null; slices: { expiry: number; atm_vol: number; fit?: { n: number; rmse_vol: number; max_abs_vol: number; k_range: number[] } }[] } | null;
  hedge: { maker: string; deposits_net: number; free: number; open_equity: number; open_positions: number; asof: number } | null;
}

const TENORS: [string, number][] = [["≤1d", 1], ["1–3d", 3], ["3–7d", 7], [">7d", Infinity]];
export const tenorBucket = (days: number) => TENORS.find(([, d]) => days <= d + 1e-9)![0];
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r4 = (x: number | null) => (x === null ? null : Math.round(x * 1e4) / 1e4);
const r7 = (x: number | null) => (x === null ? null : Math.round(x * 1e7) / 1e7);
const iso = (t: number) => new Date(t * 1000).toISOString();

export const CAVEATS = [
  "Few days of data: the venue went live on testnet on 2026-12-16, with daily expiries. Every number here has a wide error bar; none is statistically significant yet.",
  "Testnet: USDC and the options are test assets, and nobody trades to make money. Fills come from the protection agent, our demos, smoke tests and judges, not from an organic market.",
  "Our own makers: the Reference, Mistral and Sirocco makers are all operated by the Ombrelle team (Mistral and Sirocco use the reference model with other spreads and caps). Their competition is real, their independence is not.",
  "Implied vols are flat vols backed out of the filled premium (Black-76, forward = spot, r = 0, spot = the Kraken close before the fill); for spreads one vol prices both legs, and fills whose premium is outside the vol range are left out of the vol averages.",
  "Realised vol uses Kraken 15-minute closes over the option's life; payouts use the on-chain settlement price (median of the oracle sources).",
];

export function computeCalibration(i: CalInputs) {
  const byAddr = new Map(i.makers.map((m) => [m.address, m]));
  const settle = new Map<string, number>();
  for (const s of i.settlements) settle.set(`${s.asset}:${s.expiry}`, Number(s.price));
  const fills = i.positions
    .filter((p) => !p.test)
    .map((p) => {
      const asset = p.asset as Asset;
      const opened = Math.floor(Date.parse(p.opened_at) / 1000);
      const expiry = Number(p.expiry);
      const inst: Instrument = { type: p.instrument, strikes: (p.legs ?? []).map((l: any) => Number(l.strike)).sort((a: number, b: number) => a - b) };
      const size = Number(p.size);
      const premium = Number(p.premium);
      const unit = premium / size;
      const T = (expiry - opened) / YEAR;
      const S0 = spotAt(i.candles[asset] ?? [], opened);
      const iv = S0 === null ? { vol: null, note: "no spot candle at the fill" } : impliedVol(inst, S0, T, unit);
      const sett = settle.get(`${asset}:${expiry}`) ?? null;
      const rv = sett !== null ? realisedVol(i.candles[asset] ?? [], opened, expiry) : { vol: null, n: 0 };
      const payout = sett !== null ? payoff(inst, sett) * size : null;
      const maker = byAddr.get(p.maker);
      return {
        position: Number(p.id), asset, instrument: inst.type, strikes: inst.strikes, tenor_days: r4((expiry - opened) / 86_400)!, tenor: tenorBucket((expiry - opened) / 86_400),
        opened_at: iso(opened), expiry: iso(expiry), maker: maker?.id ?? p.maker, taker_side: p.taker_side as "buy" | "sell", size,
        premium_usdc: r7(premium), spot_at_fill: S0, implied_vol: r4(iv.vol), iv_note: iv.note ?? null,
        settlement: sett, realised_vol: r4(rv.vol), rv_returns: rv.n, payout_usdc: r7(payout),
        // from the maker's side: premium kept minus payout when it sold, the reverse when it bought
        maker_pnl_usdc: payout === null ? null : r7(p.taker_side === "buy" ? premium - payout : payout - premium),
        open_tx: p.open_tx,
      };
    });

  // ---- vol: quoted (implied from fills) vs realised, per underlying and tenor
  const vol = (["XLM", "BTC"] as Asset[]).flatMap((asset) =>
    TENORS.map(([tenor]) => {
      const fs = fills.filter((f) => f.asset === asset && f.tenor === tenor);
      const both = fs.filter((f) => f.implied_vol !== null && f.realised_vol !== null);
      const ivs = fs.flatMap((f) => (f.implied_vol === null ? [] : [f.implied_vol]));
      const rvs = both.map((f) => f.realised_vol!);
      return {
        asset, tenor, fills: fs.length, with_iv: ivs.length, settled_with_both: both.length,
        // all fills with an implied vol; then the settled ones, where IV and RV are compared like for like
        mean_implied_vol: r4(mean(ivs)),
        settled_implied_vol: r4(mean(both.map((f) => f.implied_vol!))), settled_realised_vol: r4(mean(rvs)),
        mean_iv_minus_rv: r4(mean(both.map((f) => f.implied_vol! - f.realised_vol!))),
        median_iv_minus_rv: r4(median(both.map((f) => f.implied_vol! - f.realised_vol!))),
        premium_usdc: r7(fs.reduce((s, f) => s + f.premium_usdc!, 0)),
        payout_usdc: r7(fs.filter((f) => f.payout_usdc !== null).reduce((s, f) => s + f.payout_usdc!, 0)),
        settled: fs.filter((f) => f.payout_usdc !== null).length,
      };
    }).filter((r) => r.fills > 0),
  );

  // ---- maker P&L (settled fills) + the reference maker's hedge
  const makers = i.makers.map((m) => {
    const fs = fills.filter((f) => f.maker === m.id);
    const settled = fs.filter((f) => f.maker_pnl_usdc !== null);
    const options = settled.reduce((s, f) => s + f.maker_pnl_usdc!, 0);
    const hedge = i.hedge && i.hedge.maker === m.id ? i.hedge.free + i.hedge.open_equity - i.hedge.deposits_net : null;
    return {
      maker: m.id, name: m.name, fills: fs.length, settled: settled.length, open: fs.length - settled.length,
      premium_sold_usdc: r7(fs.filter((f) => f.taker_side === "buy").reduce((s, f) => s + f.premium_usdc!, 0)),
      premium_bought_usdc: r7(fs.filter((f) => f.taker_side === "sell").reduce((s, f) => s + f.premium_usdc!, 0)),
      payouts_usdc: r7(settled.reduce((s, f) => s + (f.taker_side === "buy" ? f.payout_usdc! : -f.payout_usdc!), 0)),
      options_pnl_usdc: r7(options),
      hedge_pnl_usdc: r7(hedge),
      total_pnl_usdc: r7(options + (hedge ?? 0)),
    };
  });

  // ---- RFQ competition
  const comp = i.rfqs.filter((r) => r.quotes.length >= 1);
  const multi = comp.filter((r) => r.quotes.length >= 2);
  const rfq = {
    rfqs: comp.length,
    with_competition: multi.length,
    by_source: { gateway: comp.filter((r) => r.source === "gateway").length, agent: comp.filter((r) => r.source === "agent").length },
    makers: i.makers.map((m) => {
      const mine = comp.filter((r) => r.quotes.some((q) => q.maker === m.id));
      const wins = comp.filter((r) => r.winner === m.id).length;
      const gaps = multi.flatMap((r) => {
        const q = r.quotes.find((x) => x.maker === m.id);
        const best = Math.min(...r.quotes.map((x) => x.premium));
        return q && best > 0 ? [(q.premium - best) / best] : [];
      });
      return { maker: m.id, quoted: mine.length, best: wins, hit_rate: mine.length ? r4(wins / mine.length) : null, median_gap_to_best: r4(median(gaps)), mean_gap_to_best: r4(mean(gaps)) };
    }),
    // relative spread between the best and the worst quote of the same RFQ (by premium)
    spread_between_makers: {
      median: r4(median(multi.map((r) => (Math.max(...r.quotes.map((q) => q.premium)) - Math.min(...r.quotes.map((q) => q.premium))) / Math.min(...r.quotes.map((q) => q.premium))).filter(Number.isFinite))),
      mean: r4(mean(multi.map((r) => (Math.max(...r.quotes.map((q) => q.premium)) - Math.min(...r.quotes.map((q) => q.premium))) / Math.min(...r.quotes.map((q) => q.premium))).filter(Number.isFinite))),
    },
  };

  const svi = i.svi && {
    asof: i.svi.asof ? iso(i.svi.asof) : null,
    slices: i.svi.slices.map((s) => ({ expiry: iso(s.expiry), atm_vol: r4(s.atm_vol), marks: s.fit?.n ?? null, rmse_vol_pts: s.fit ? r4(s.fit.rmse_vol * 100) : null, max_abs_vol_pts: s.fit ? r4(s.fit.max_abs_vol * 100) : null })),
    mean_rmse_vol_pts: r4(mean(i.svi.slices.flatMap((s) => (s.fit ? [s.fit.rmse_vol * 100] : [])))),
  };

  const first = fills.map((f) => Date.parse(f.opened_at) / 1000).sort((a, b) => a - b)[0] ?? i.now;
  return {
    generated_at: iso(i.now),
    period: { from: iso(first), to: iso(i.now) },
    caveats: CAVEATS,
    vol,
    makers,
    hedge: i.hedge && { maker: i.hedge.maker, deposits_net_usdc: i.hedge.deposits_net, free_usdc: i.hedge.free, open_equity_usdc: i.hedge.open_equity, open_positions: i.hedge.open_positions, asof: iso(i.hedge.asof), unit: "Noether test USDC" },
    rfq,
    svi,
    fills,
  };
}
export type Calibration = ReturnType<typeof computeCalibration>;

/** The compact view served at GET /api/calibration. */
export function compact(c: Calibration) {
  return {
    generated_at: c.generated_at,
    period: c.period,
    vol: c.vol.map((v) => ({ asset: v.asset, tenor: v.tenor, fills: v.fills, iv_all: v.mean_implied_vol, iv_settled: v.settled_implied_vol, rv_settled: v.settled_realised_vol, iv_minus_rv_median: v.median_iv_minus_rv, premium: v.premium_usdc, payout: v.payout_usdc })),
    makers: c.makers.map((m) => ({ maker: m.maker, fills: m.fills, options_pnl: m.options_pnl_usdc, hedge_pnl: m.hedge_pnl_usdc, total_pnl: m.total_pnl_usdc })),
    rfq: { rfqs: c.rfq.rfqs, spread_median: c.rfq.spread_between_makers.median, hit_rates: Object.fromEntries(c.rfq.makers.map((m) => [m.maker, m.hit_rate])) },
    svi_rmse_vol_pts: c.svi?.mean_rmse_vol_pts ?? null,
    caveats: c.caveats.map((x) => x.split(/[:(]/)[0].trim()),
  };
}

// ------------------------------------------------------------------ gathering (I/O)
const UA = { "user-agent": "ombrelle-calibration" };
async function getJson(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${url.split("?")[0]} → ${r.status}`);
  return r.json() as Promise<any>;
}

/** Kraken public OHLC, 15-minute closes (the last ~7.5 days); merge with a cache for older history. */
export async function krakenCandles(asset: Asset): Promise<Candle[]> {
  const pair = asset === "XLM" ? "XLMUSD" : "XBTUSD";
  const j = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=15`);
  if (j.error?.length) throw new Error(`kraken ${j.error.join(",")}`);
  const key = Object.keys(j.result).find((k) => k !== "last")!;
  const rows: any[] = j.result[key];
  // [time (open), o, h, l, c, ...]; the last row is the candle still open
  return rows.slice(0, -1).map((r) => ({ t: Number(r[0]) + 900, c: Number(r[4]) }));
}

export interface GatherSources {
  indexer: string; // base URL of the indexer read API (or the gateway's /api/indexer)
  agent?: { base: string; headers?: Record<string, string> };
  gatewayRfqs?: () => Promise<any[]>; // RFQ log records
  referenceModel?: string; // URL of the reference maker's /model
  candleCache: { get(): Promise<Record<Asset, Candle[]> | undefined>; set(v: Record<Asset, Candle[]>): Promise<void> };
  hedge?: () => Promise<CalInputs["hedge"]>;
  now?: number;
}

export async function gatherCalibration(s: GatherSources): Promise<CalInputs> {
  const now = s.now ?? Math.floor(Date.now() / 1000);
  const [pos, sets, mk] = await Promise.all([
    getJson(`${s.indexer}/positions?limit=1000`),
    getJson(`${s.indexer}/settlements?limit=1000`),
    getJson(`${s.indexer}/makers`),
  ]);
  // calibration is about our makers: self-registered makers' quotes are left out of
  // the competition stats so a stranger quoting far off can't move them
  const makers = (mk.makers ?? []).filter((m: any) => !m.self_registered).map((m: any) => ({ id: m.id, name: m.name, address: m.address }));
  const ours = new Set(makers.map((m: any) => m.id));
  const idOf = (nameOrId: string) => makers.find((m: any) => m.id === nameOrId || m.name === nameOrId)?.id ?? nameOrId;

  const cached = (await s.candleCache.get()) ?? { XLM: [], BTC: [] };
  const candles = { XLM: cached.XLM ?? [], BTC: cached.BTC ?? [] } as Record<Asset, Candle[]>;
  for (const a of ["XLM", "BTC"] as Asset[]) {
    try {
      candles[a] = mergeCandles(candles[a], await krakenCandles(a));
    } catch {
      /* keep the cache: a Kraken outage must not erase history */
    }
  }
  await s.candleCache.set(candles);

  const rfqs: RfqObs[] = [];
  if (s.gatewayRfqs) {
    for (const r of await s.gatewayRfqs()) rfqs.push({ source: "gateway", ts: r.ts, winner: r.winner, quotes: (r.quotes ?? []).filter((q: any) => ours.has(q.maker)).map((q: any) => ({ maker: q.maker, premium: Number(q.premium) })) });
  }
  if (s.agent) {
    const pol = await getJson(`${s.agent.base}/policies`, s.agent.headers).catch(() => ({ policies: [] }));
    for (const p of pol.policies ?? []) {
      const dec = await getJson(`${s.agent.base}/policies/${p.id}/decisions?limit=5000`, s.agent.headers).catch(() => ({ decisions: [] }));
      for (const d of dec.decisions ?? []) {
        for (const a of d.alternatives ?? []) {
          const quotes = (a.quotes ?? []).map((q: any) => ({ maker: idOf(q.maker), premium: Number(q.premium) })).filter((q: any) => Number.isFinite(q.premium) && ours.has(q.maker));
          if (!quotes.length) continue;
          const best = quotes.reduce((x: any, y: any) => (y.premium < x.premium ? y : x));
          rfqs.push({ source: "agent", ts: d.ts, winner: best.maker, quotes });
        }
      }
    }
  }
  let svi: CalInputs["svi"] = null;
  if (s.referenceModel) {
    const m = await getJson(s.referenceModel).catch(() => null);
    if (m?.btc?.slices) svi = { asof: m.btc.asof ?? null, slices: m.btc.slices };
  }
  const hedge = s.hedge ? await s.hedge().catch(() => null) : null;
  return { now, positions: pos.positions ?? [], settlements: sets.settlements ?? [], makers, candles, rfqs, svi, hedge };
}

/** What an account has in open Noether positions: ids and total equity, in Noether USDC. */
export async function noetherEquity(o: {
  address: string; market: string;
  read: (contract: string, fn: string, args: any[]) => Promise<any>; toAddressArg: (a: string) => any; toU64Arg: (n: number) => any;
}): Promise<{ ids: any[]; equity: number }> {
  const ids: any[] = (await o.read(o.market, "get_trader_position_ids", [o.toAddressArg(o.address)])) ?? [];
  let equity = 0;
  for (const id of ids) equity += Number(await o.read(o.market, "get_position_equity", [o.toU64Arg(Number(id))])) / 1e7;
  return { ids, equity };
}

/** Reference maker's Noether hedge: free balance + open position equity − net deposits (Horizon payments). */
export async function noetherHedge(o: {
  address: string; asset: { code: string; issuer: string }; market: string; maker: string;
  read: (contract: string, fn: string, args: any[]) => Promise<any>; toAddressArg: (a: string) => any; toU64Arg: (n: number) => any;
  horizon?: string;
}): Promise<CalInputs["hedge"]> {
  const horizon = o.horizon ?? "https://horizon-testnet.stellar.org";
  const acct = await getJson(`${horizon}/accounts/${o.address}`);
  const free = Number(acct.balances.find((b: any) => b.asset_code === o.asset.code && b.asset_issuer === o.asset.issuer)?.balance ?? 0);
  let deposits = 0;
  let url = `${horizon}/accounts/${o.address}/payments?limit=200&order=asc`;
  for (let page = 0; page < 20 && url; page++) {
    const j = await getJson(url);
    const recs = j._embedded?.records ?? [];
    for (const p of recs) {
      if (p.type !== "payment" || p.asset_code !== o.asset.code || p.asset_issuer !== o.asset.issuer) continue;
      if (p.to === o.address) deposits += Number(p.amount);
      if (p.from === o.address) deposits -= Number(p.amount);
    }
    url = recs.length === 200 ? j._links?.next?.href : "";
  }
  const { ids, equity } = await noetherEquity(o);
  return { maker: o.maker, deposits_net: deposits, free, open_equity: Math.round(equity * 1e7) / 1e7, open_positions: ids.length, asof: Math.floor(Date.now() / 1000) };
}
