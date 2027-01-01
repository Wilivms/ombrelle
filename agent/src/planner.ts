// Pure decision logic: given a policy and the account's current positions,
// which trades to request now. No I/O; every decision carries its reason.
import { isFixed, type Policy } from "./policy.ts";
import { MIN_SIZE } from "../../shared/src/rfq.ts";

export interface SeriesInfo {
  id: number;
  asset: "XLM" | "BTC";
  kind: "call" | "put";
  strike: number;
  expiry: number;
}

export interface PositionInfo {
  id: string;
  instrument: "Put" | "CoveredCall" | "CallSpread" | "PutSpread";
  asset: "XLM" | "BTC";
  expiry: number;
  size: number;
  takerSide: "buy" | "sell";
  strike: number;
}

export interface Leg {
  side: "buy" | "sell";
  type: "Put" | "CoveredCall";
  size: number;
  candidates: SeriesInfo[]; // one per eligible expiry, same moneyness rule
  reason: string;
  /** a fixed-floor put: one series, the total budget applies, no roll */
  fixed?: boolean;
}

export interface Plan {
  legs: Leg[];
  skipped: string[];
}

export const MIN_TENOR = 12 * 3600; // don't open anything expiring within 12 h
/** a floor to a chosen date (Policy.floorDate) is bought up to this long before it: the date is the user's, nothing later replaces it */
export const FLOOR_DATE_MIN_TENOR = 2 * 3600;
/**
 * Rolls use expiries at least 3.5 days out when one is listed (the keeper lists
 * the next 5 daily expiries, so right after a roll the +4 and +5 day expiries
 * qualify). Two rolls of one policy are then more than 3.5 days apart, so a
 * policy never has more than ROLLS_PER_PERIOD fills in the on-chain 7-day window.
 */
export const ROLL_MIN_TENOR = 3.5 * 86400;
export const ROLLS_PER_PERIOD = 2;
/** a roll happens within this long after the expiry it replaces */
export const ROLL_SLACK = 1800;
/** testnet ledger close time used to place on-chain history in time (s) */
export const LEDGER_SECS = 5;
/** margin added when waiting for an on-chain window entry to drop out */
export const WINDOW_MARGIN = 600;
export { MIN_SIZE };

export interface PlanInput {
  policy: Policy;
  now: number;
  spot: number;
  series: SeriesInfo[]; // live listed series of the policy asset
  positions: PositionInfo[]; // open positions of the account (any)
  maxExpiry: number; // on-chain rule A max_expiry
  maxSizePerFill: number; // on-chain rule A, per asset
  xlmFree: number; // XLM in the account (covered-call collateral)
  /** last expiry the services settle and pay out (shared/src/grid.ts listUntil): nothing later is bought */
  listUntil?: number;
}

const iso = (t: number) => new Date(t * 1000).toISOString();
const EPS = 1e-9;

/** Last day a fixed floor can reach: the policy end, the on-chain max expiry, and what the services settle. */
export const floorHorizon = (end: number, maxExpiry: number, listUntil = Infinity) => Math.min(end, maxExpiry, listUntil);

/**
 * The floor of a fixed policy, chosen once when it is drafted: the last listed expiry on or before `last` (at least
 * MIN_TENOR away) and, there, the highest put strike at or below spot × pct. Null when nothing is listed.
 */
export function chooseFloor(series: SeriesInfo[], spot: number, pct: number, now: number, last: number): SeriesInfo | null {
  const puts = series.filter((s) => s.kind === "put" && s.expiry >= now + MIN_TENOR && s.expiry <= last);
  const expiries = [...new Set(puts.map((s) => s.expiry))].sort((a, b) => b - a);
  for (const e of expiries) {
    const c = puts.filter((s) => s.expiry === e && s.strike <= spot * pct + 1e-12).sort((a, b) => b.strike - a.strike);
    if (c.length) return c[0];
  }
  return null;
}

/**
 * The series a fixed floor buys now: on the last listed expiry on or before `last`, the put at `strike`, or else the
 * lowest listed strike above it (far expiries are listed on a coarser ladder: BTC 5,000 USD steps against 500 near
 * expiry). The floor can only go up this way, and the protection keeps its date: a shorter put at the exact strike
 * is never chosen over the expiry the policy asked for.
 */
export function floorSeries(series: SeriesInfo[], strike: number, now: number, last: number): SeriesInfo | null {
  const puts = series.filter((s) => s.kind === "put" && s.expiry >= now + MIN_TENOR && s.expiry <= last);
  const expiries = [...new Set(puts.map((s) => s.expiry))].sort((a, b) => b - a);
  for (const e of expiries) {
    const c = puts.filter((s) => s.expiry === e && s.strike >= strike - EPS).sort((a, b) => a.strike - b.strike);
    if (c.length) return c[0];
  }
  return null;
}

function eligibleExpiries(inp: PlanInput): number[] {
  const last = Math.min(inp.policy.end, inp.maxExpiry, inp.listUntil ?? Infinity);
  const all = [...new Set(inp.series.map((s) => s.expiry))].filter((e) => e >= inp.now + MIN_TENOR && e <= last).sort((a, b) => a - b);
  // rolls stay ROLL_MIN_TENOR apart when the grid allows it (the period budget is sized on that)
  const long = all.filter((e) => e >= inp.now + ROLL_MIN_TENOR);
  // near the policy end: one last roll to the last expiry, not daily ones
  return long.length ? long : all.slice(-1);
}

/** Per expiry: the put with the highest strike <= spot * pct. */
function putsAt(inp: PlanInput, pct: number): SeriesInfo[] {
  const k = inp.spot * pct;
  return eligibleExpiries(inp).flatMap((e) => {
    const c = inp.series.filter((s) => s.expiry === e && s.kind === "put" && s.strike <= k + 1e-12).sort((a, b) => b.strike - a.strike);
    return c.length ? [c[0]] : [];
  });
}

/** Per expiry: the call with the lowest strike >= spot * pct. */
function callsAt(inp: PlanInput, pct: number): SeriesInfo[] {
  const k = inp.spot * pct;
  return eligibleExpiries(inp).flatMap((e) => {
    const c = inp.series.filter((s) => s.expiry === e && s.kind === "call" && s.strike >= k - 1e-12).sort((a, b) => a.strike - b.strike);
    return c.length ? [c[0]] : [];
  });
}

export function plan(inp: PlanInput): Plan {
  const { policy: p, now } = inp;
  const legs: Leg[] = [];
  const skipped: string[] = [];
  if (now >= p.end) return { legs, skipped: ["policy ended"] };
  const live = inp.positions.filter((x) => x.asset === p.asset && x.expiry > now);
  const min = MIN_SIZE[p.asset];

  if (isFixed(p)) {
    const K = p.floorStrike;
    const last = floorHorizon(p.end, inp.maxExpiry, inp.listUntil);
    if (K == null) skipped.push("puts: the floor strike is not set yet");
    else {
      // only puts at or above the floor count: a cheaper, lower put would lower the floor
      const held = live.filter((x) => x.instrument === "Put" && x.takerSide === "buy" && x.strike >= K - EPS);
      const covered = held.reduce((a, x) => a + x.size, 0);
      const need = p.size - covered;
      if (need < min) skipped.push(`puts: floor ${K} USD held on ${covered} of ${p.size} ${p.asset} until ${iso(Math.min(...held.map((x) => x.expiry)))}`);
      else if (p.floorDate != null) {
        // the one put of the date the user chose, at the floor's strike: a shorter or higher one is never bought instead
        const D = p.floorDate;
        const s = inp.series.find((x) => x.kind === "put" && x.expiry === D && Math.abs(x.strike - K) < EPS);
        const size = Math.min(need, inp.maxSizePerFill);
        if (now >= D) skipped.push(`puts: the floor's date ${iso(D)} is reached`);
        else if (D > inp.maxExpiry) skipped.push(`puts: the account's on-chain rule only allows expiries to ${iso(inp.maxExpiry)}, before the floor's date ${iso(D)}`);
        else if (D < now + FLOOR_DATE_MIN_TENOR) skipped.push(`puts: less than ${FLOOR_DATE_MIN_TENOR / 3600} h to the floor's date ${iso(D)}, too late to buy it`);
        else if (!s) skipped.push(`puts: the ${K} USD put to ${iso(D)} is not in the indexer yet; nothing else is bought instead`);
        else legs.push({ side: "buy", type: "Put", size, candidates: [s], fixed: true, reason: `fixed floor: ${size} of ${need} unprotected ${p.asset} (target ${p.size}) at ${K} USD until ${iso(D)}` });
      } else {
        const s = floorSeries(inp.series, K, now, last);
        const size = Math.min(need, inp.maxSizePerFill);
        if (!s) skipped.push(`puts: no listed put at or above the floor strike ${K} USD expiring by ${iso(last)}; the floor is never lowered, so nothing is bought`);
        else {
          const at = Math.abs(s.strike - K) < EPS ? `at ${K} USD` : `at ${s.strike} USD (floor ${K} USD: the nearest listed strike above it on that expiry)`;
          legs.push({ side: "buy", type: "Put", size, candidates: [s], fixed: true, reason: `fixed floor: ${size} of ${need} unprotected ${p.asset} (target ${p.size}) ${at} until ${iso(s.expiry)}` });
        }
      }
    }
  } else if (p.strategy !== "covered_call_weekly") {
    const covered = live.filter((x) => x.instrument === "Put" && x.takerSide === "buy").reduce((a, x) => a + x.size, 0);
    const need = p.size - covered;
    if (need < min) skipped.push(`puts: ${covered} of ${p.size} ${p.asset} already protected`);
    else {
      const cands = putsAt(inp, p.putStrikePct!);
      const size = Math.min(need, inp.maxSizePerFill);
      if (!cands.length) skipped.push(`puts: no listed put at or below ${(p.putStrikePct! * 100).toFixed(0)} % of spot with an expiry before ${new Date(Math.min(p.end, inp.maxExpiry) * 1000).toISOString()}`);
      else legs.push({ side: "buy", type: "Put", size, candidates: cands, reason: `protect ${size} of ${need} unprotected ${p.asset} (target ${p.size}) below ${(p.putStrikePct! * 100).toFixed(0)} % of spot ${inp.spot}` });
    }
  }
  if (p.strategy !== "protective_put") {
    const open = live.filter((x) => x.instrument === "CoveredCall" && x.takerSide === "sell");
    if (open.length) skipped.push(`calls: covered call ${open.map((x) => x.id).join(",")} still open until ${new Date(Math.max(...open.map((x) => x.expiry)) * 1000).toISOString()}`);
    else {
      const size = Math.min(p.size, inp.xlmFree, inp.maxSizePerFill);
      const cands = callsAt(inp, p.callStrikePct!);
      if (size < min) skipped.push(`calls: only ${inp.xlmFree} XLM free to cover a call`);
      else if (!cands.length) skipped.push(`calls: no listed call at or above ${(p.callStrikePct! * 100).toFixed(0)} % of spot`);
      else legs.push({ side: "sell", type: "CoveredCall", size, candidates: cands, reason: `sell a covered call on ${size} XLM at or above ${(p.callStrikePct! * 100).toFixed(0)} % of spot ${inp.spot}, rolled at expiry` });
    }
  }
  return { legs, skipped };
}

export interface Offer {
  series: SeriesInfo;
  premium: number; // USDC, total
}

/** Best quote: buyer pays the least premium per day of protection; seller earns the most per day. */
export function pickBest<T extends Offer>(leg: Leg, offers: T[], now: number): T | null {
  if (!offers.length) return null;
  const perDay = (o: T) => o.premium / Math.max((o.series.expiry - now) / 86400, 1 / 24);
  return [...offers].sort((a, b) => (leg.side === "buy" ? perDay(a) - perDay(b) : perDay(b) - perDay(a)))[0];
}

/** USDC premium already paid (buys) in the trailing 7 days, from the decision log. */
export function spentLastWeek(fills: { ts: number; side: "buy" | "sell"; premium: number }[], now: number): number {
  return fills.filter((f) => f.side === "buy" && f.ts > now - 7 * 86400).reduce((a, f) => a + f.premium, 0);
}

/**
 * The on-chain rolling window of the account's market rule (all policies on the
 * account share it), for one underlying, placed in time.
 */
export interface PeriodBudget {
  cap: number; // max size per period, this underlying
  premiumCap: number; // max premium per period, all underlyings
  periodSecs: number;
  entries: { at: number; size: number; premium: number; asset: "XLM" | "BTC" }[];
  asset: "XLM" | "BTC";
}

export function periodBudget(inst: {
  assets: { asset: "XLM" | "BTC"; maxSizePerPeriod: number }[]; maxPremiumPerPeriod: number; periodLedgers: number;
  history?: { ledger: number; asset: "XLM" | "BTC"; size: number; premium: number }[]; latestLedger?: number;
}, asset: "XLM" | "BTC", now: number): PeriodBudget {
  const latest = inst.latestLedger ?? 0;
  return {
    asset,
    cap: inst.assets.find((a) => a.asset === asset)?.maxSizePerPeriod ?? 0,
    premiumCap: inst.maxPremiumPerPeriod,
    periodSecs: inst.periodLedgers * LEDGER_SECS,
    entries: (inst.history ?? []).map((h) => ({ at: now - (latest - h.ledger) * LEDGER_SECS, size: h.size, premium: h.premium, asset: h.asset })),
  };
}

const inWindow = (b: PeriodBudget, at: number, t: number) => at + b.periodSecs > t;
/** size of this underlying counted in the window at time t */
export const sizeUsedAt = (b: PeriodBudget, t: number, extra: { at: number; size: number }[] = []) =>
  [...b.entries.filter((e) => e.asset === b.asset), ...extra].filter((e) => inWindow(b, e.at, t)).reduce((a, e) => a + e.size, 0);
export const premiumUsedAt = (b: PeriodBudget, t: number) => b.entries.filter((e) => inWindow(b, e.at, t)).reduce((a, e) => a + e.premium, 0);

/** Earliest time >= now when a fill of `size` fits the window (null: never, size > cap). */
export function freeAt(b: PeriodBudget, size: number, now: number): number | null {
  if (size > b.cap + 1e-9) return null;
  if (sizeUsedAt(b, now) + size <= b.cap + 1e-9) return now;
  const drops = b.entries.filter((e) => e.asset === b.asset && inWindow(b, e.at, now)).map((e) => e.at + b.periodSecs).sort((x, y) => x - y);
  for (const t of drops) if (sizeUsedAt(b, t + 1) + size <= b.cap + 1e-9) return t + WINDOW_MARGIN;
  return null;
}

/** Would the next roll (at `expiry`, same size) still fit once this fill is in the window? */
export const rollFits = (b: PeriodBudget, size: number, now: number, expiry: number) =>
  sizeUsedAt(b, expiry + ROLL_SLACK, [{ at: now, size }]) + size <= b.cap + 1e-9;

/**
 * Per-period caps for the shared rule of one account, from every policy on it:
 * each policy fills at most ROLLS_PER_PERIOD times per window, plus one roll of
 * headroom (a re-hedge after a size change, a late roll).
 */
export function ruleCaps(policies: { asset: "XLM" | "BTC"; size: number; maxPremiumPerWeek: number }[]) {
  const per = (a: "XLM" | "BTC") => policies.filter((p) => p.asset === a);
  const caps = (["XLM", "BTC"] as const).map((asset) => {
    const ps = per(asset);
    const perFill = Math.max(0, ...ps.map((p) => p.size));
    return { asset, maxSizePerFill: perFill, maxSizePerPeriod: ps.reduce((a, p) => a + p.size, 0) * ROLLS_PER_PERIOD + perFill };
  }).filter((c) => c.maxSizePerFill > 0);
  const weekly = policies.reduce((a, p) => a + p.maxPremiumPerWeek, 0);
  return { assets: caps, maxPremiumPerPeriod: weekly * 2 };
}
