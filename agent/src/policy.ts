// Protection policies: the LLM output schema (what Claude may return), the
// validated policy the executor runs, and the on-chain limits a policy needs.
// The LLM only proposes; limits are enforced by the smart-account policy
// contracts (MarketLimitsPolicy rule A, TransferToPolicy rules B/C).
import * as z from "zod/v4";
import { MIN_SIZE } from "../../shared/src/rfq.ts";

export const STRATEGIES = ["protective_put", "covered_call_weekly", "collar"] as const;
export type Strategy = (typeof STRATEGIES)[number];

/** Exactly what the model must return (structured outputs). */
export const IntentSchema = z.object({
  decision: z.enum(["policy", "clarify", "refuse"]),
  message: z.string(),
  policy: z
    .object({
      strategy: z.enum(STRATEGIES),
      asset: z.enum(["XLM", "BTC"]),
      size_mode: z.enum(["fraction", "units"]),
      size_value: z.number(),
      put_strike_pct: z.number().nullable(),
      call_strike_pct: z.number().nullable(),
      end_date: z.string(),
      max_premium_per_week_usdc: z.number().nullable(),
      max_total_premium_usdc: z.number().nullable(),
    })
    .nullable(),
});
export type Intent = z.infer<typeof IntentSchema>;
export type DraftPolicy = NonNullable<Intent["policy"]>;

export interface Holdings {
  XLM: number;
  USDC: number;
  BTC?: number;
}

/** A validated policy, sizes resolved to units of the underlying. */
export interface Policy {
  strategy: Strategy;
  asset: "XLM" | "BTC";
  size: number;
  putStrikePct: number | null;
  callStrikePct: number | null;
  start: number; // unix
  end: number; // unix, end of end_date (UTC)
  /**
   * USDC. Rolling policies and covered calls: the weekly budget. Fixed-floor policies: equal to maxPremiumTotal
   * (kept so a front end that still reads only this field installs a per-fill cap the single put fits in).
   */
  maxPremiumPerWeek: number;
  sentence: string;
  /**
   * How the put leg works. "fixed" (every put policy drafted since 2026-12-23): one put at a strike chosen when
   * the policy is drafted, to the last listed expiry on or before the end, never rolled to a lower strike.
   * Absent or "rolling": the earlier behaviour (5-day puts re-struck at a % of the new spot), kept for policies
   * that were already running so their signed rules keep working.
   */
  mode?: "rolling" | "fixed";
  /** fixed: the put strike (USD per unit of the asset), chosen once */
  floorStrike?: number;
  /** fixed: the expiry the floor was priced to when drafted (the agent buys the last listed expiry <= end) */
  floorExpiry?: number;
  /**
   * fixed, drafted since 2026-12-24 (DECISIONS E21): 08:00 UTC on the end date. The floor is the one put struck at
   * floorStrike that expires then, listed on demand when the policy was drafted; no other put is ever bought. Absent
   * for older policies, for ends after the last listable day, and when that put could not be listed.
   */
  floorDate?: number;
  /** fixed: USDC the puts of this policy may cost in total, over its whole life */
  maxPremiumTotal?: number;
  /** fixed: fills before this time (a policy migrated from rolling) are not part of the floor */
  fixedSince?: number;
}

export const isFixed = (p: Policy) => p.mode === "fixed" && p.strategy !== "covered_call_weekly";
const WEEK = 7 * 86_400;
/** whole weeks from `from` to `to`, at least 1 */
export const weeksBetween = (from: number, to: number) => Math.max(1, Math.ceil((to - from) / WEEK));

export const DEFAULTS = { putStrikePct: 0.9, callStrikePct: 1.05, budgetPctPerWeek: 0.01 };
export const BOUNDS = { put: [0.7, 1.0], call: [1.0, 1.5], maxDays: 120 } as const;

export class PolicyRejected extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("; "));
    this.problems = problems;
  }
}

/** Business validation of a draft: never trust the model's numbers. */
export function validateDraft(d: DraftPolicy, holdings: Holdings, spot: number, now: number, sentence: string): Policy {
  const p: string[] = [];
  const wantsPut = d.strategy !== "covered_call_weekly";
  const wantsCall = d.strategy !== "protective_put";
  if (wantsCall && d.asset !== "XLM") p.push("covered calls exist on XLM only (they are covered by XLM)");
  let size = NaN;
  if (d.size_mode === "fraction") {
    if (!(d.size_value > 0 && d.size_value <= 1)) p.push("fraction must be in (0, 1]");
    const held = holdings[d.asset] ?? 0;
    if (d.asset === "BTC" && !holdings.BTC) p.push("BTC holdings are not visible on Stellar: give an amount in BTC");
    size = d.size_value * held;
  } else {
    if (!(d.size_value > 0)) p.push("amount must be positive");
    size = d.size_value;
  }
  if (wantsCall && size > holdings.XLM + 1e-9) p.push(`covered calls need the XLM in the account (${holdings.XLM} XLM held)`);
  // the same minimum for both assets' options: a rule under it would be signed and never trade
  if (size >= 0 && size < MIN_SIZE[d.asset] - 1e-9) p.push(`the smallest option is ${MIN_SIZE[d.asset]} ${d.asset}, and this is ${+size.toFixed(7)} ${d.asset}`);
  const putPct = wantsPut ? (d.put_strike_pct ?? DEFAULTS.putStrikePct) : null;
  const callPct = wantsCall ? (d.call_strike_pct ?? DEFAULTS.callStrikePct) : null;
  if (putPct !== null && (putPct < BOUNDS.put[0] || putPct > BOUNDS.put[1])) p.push(`put strike must be ${BOUNDS.put[0] * 100}-${BOUNDS.put[1] * 100} % of spot`);
  if (callPct !== null && (callPct < BOUNDS.call[0] || callPct > BOUNDS.call[1])) p.push(`call strike must be ${BOUNDS.call[0] * 100}-${BOUNDS.call[1] * 100} % of spot`);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.end_date);
  const end = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59, 59) / 1000 : NaN;
  if (!Number.isFinite(end)) p.push("end_date must be YYYY-MM-DD");
  else if (end <= now + 86400) p.push("the policy must last at least a day");
  else if (end > now + BOUNDS.maxDays * 86400) p.push(`policies last at most ${BOUNDS.maxDays} days`);
  const notional = size * spot;
  const round2 = (x: number) => Math.round(x * 100) / 100;
  if (!wantsPut) {
    // covered calls: a weekly budget field, as before (sales pay no premium; the field only sizes the rule)
    const budget = d.max_premium_per_week_usdc ?? Math.max(1, round2(notional * DEFAULTS.budgetPctPerWeek));
    if (!(budget > 0)) p.push("weekly premium budget must be positive");
    if (p.length) throw new PolicyRejected(p);
    return { strategy: d.strategy, asset: d.asset, size, putStrikePct: putPct, callStrikePct: callPct, start: Math.floor(now), end, maxPremiumPerWeek: budget, sentence };
  }
  // puts: one premium for the whole period, so one total budget. A stated weekly budget counts for every week of the
  // policy; with none, the default is what the old weekly default (1 % of the protected value a week) allowed in total.
  const weeks = Number.isFinite(end) ? weeksBetween(now, end) : 1;
  // with no budget stated, /intent replaces this with one set from today's quote (pricing.ts liveDefaultBudget); this
  // rule stays only when nobody quotes. A default never exceeds the account's USDC; a stated budget is never changed.
  const stated = d.max_total_premium_usdc ?? (d.max_premium_per_week_usdc != null ? round2(d.max_premium_per_week_usdc * weeks) : null);
  const total = stated ?? Math.min(Math.max(1, round2(notional * DEFAULTS.budgetPctPerWeek * weeks)), Math.floor(holdings.USDC * 100) / 100);
  if (stated === null && !(holdings.USDC >= 0.01)) p.push("the account holds no USDC to pay a premium");
  else if (!(total > 0)) p.push("premium budget must be positive");
  if (stated !== null && total > holdings.USDC) p.push(`premium budget ${total} USDC exceeds the account's ${holdings.USDC} USDC`);
  if (p.length) throw new PolicyRejected(p);
  return {
    strategy: d.strategy, asset: d.asset, size, putStrikePct: putPct, callStrikePct: callPct, start: Math.floor(now), end,
    maxPremiumPerWeek: total, maxPremiumTotal: total, mode: "fixed", sentence,
  };
}

/** Where the policy's budget figure came from. */
export const budgetSource = (d: DraftPolicy): "stated" | "stated_weekly" | "default" =>
  d.max_total_premium_usdc != null ? "stated" : d.max_premium_per_week_usdc != null ? (d.strategy === "covered_call_weekly" ? "stated" : "stated_weekly") : "default";

const LEDGER_SECS = 5;
const DAY = 86_400;
const WEEK_LEDGERS = (7 * DAY) / LEDGER_SECS;

/**
 * On-chain limits this policy needs, as plain numbers. `trades`, `asset`, `maxExpiry`, `premiumPerWeek` are the
 * original fields (a front end that reads only these still installs working rules). The rest is the exact rule to
 * install, `market_limits` (rule A) and `transfer_to` (rules B/C):
 *  - fixed-floor puts: one window that covers the whole policy, so `max_premium_per_period` is a total budget
 *    enforced on-chain, and room for the put plus one tail put (DECISIONS E19);
 *  - covered calls: a 7-day window as before (weekly rolls; sales pay no premium).
 */
export function requiredLimits(pol: Policy, now = pol.start) {
  const trades = [...(pol.strategy !== "covered_call_weekly" ? ["buy_put"] : []), ...(pol.strategy !== "protective_put" ? ["sell_covered_call"] : [])];
  const base = { trades, asset: pol.asset, maxExpiry: pol.end, premiumPerWeek: pol.maxPremiumPerWeek };
  const maxExpiry = pol.end + DAY;
  const bits = (trades.includes("buy_put") ? 1 : 0) | (trades.includes("sell_covered_call") ? 8 : 0);
  if (!isFixed(pol)) {
    // as installed by the front end since 2026-12-22 (app/src/wallet/passkey.ts): 7-day window, 3 rolls of headroom
    return {
      ...base, budget: { kind: "weekly" as const, per_week_usdc: pol.maxPremiumPerWeek, total_usdc: null },
      market_limits: { allowed_trades: bits, assets: [{ asset: pol.asset, max_size_per_fill: pol.size, max_size_per_period: pol.size * 3 }], max_premium_per_fill: pol.maxPremiumPerWeek, max_premium_per_period: pol.maxPremiumPerWeek * 2, period_ledgers: WEEK_LEDGERS, max_expiry: maxExpiry },
      usdc_transfer: trades.includes("buy_put") ? { to: "market", max_per_transfer: pol.maxPremiumPerWeek, max_per_period: pol.maxPremiumPerWeek * 2, period_ledgers: WEEK_LEDGERS } : null,
      xlm_transfer: trades.includes("sell_covered_call") ? { to: "market", max_per_transfer: pol.size, max_per_period: pol.size * 3, period_ledgers: WEEK_LEDGERS } : null,
    };
  }
  const total = pol.maxPremiumTotal!;
  // the window must still cover the policy when the last fill happens (just before maxExpiry): from now to maxExpiry, plus a day
  const periodLedgers = Math.ceil((maxExpiry + DAY - now) / LEDGER_SECS);
  // a collar's calls roll weekly inside the same window: one fill per week of the policy, plus one of headroom
  const callFills = trades.includes("sell_covered_call") ? weeksBetween(now, pol.end) + 1 : 0;
  return {
    ...base, budget: { kind: "total" as const, per_week_usdc: null, total_usdc: total },
    market_limits: { allowed_trades: bits, assets: [{ asset: pol.asset, max_size_per_fill: pol.size, max_size_per_period: pol.size * (2 + callFills) }], max_premium_per_fill: total, max_premium_per_period: total, period_ledgers: periodLedgers, max_expiry: maxExpiry },
    usdc_transfer: { to: "market", max_per_transfer: total, max_per_period: total, period_ledgers: periodLedgers },
    xlm_transfer: callFills ? { to: "market", max_per_transfer: pol.size, max_per_period: pol.size * callFills, period_ledgers: periodLedgers } : null,
  };
}

/**
 * How the installed rule caps a fixed-floor policy's spending: "total" when its window covers the whole policy, so its
 * `max_premium_per_period` is a total for the account (every policy on that rule together); "weekly" for a 7-day window
 * (a front end that still installs weekly rules): the agent still never spends more than the policy's total, and the
 * on-chain per-fill cap still bounds each purchase.
 */
export function budgetEnforcement(pol: Policy, inst: Pick<InstalledLimits, "periodLedgers">, now: number): "total" | "weekly" | null {
  if (!isFixed(pol)) return null;
  return now + inst.periodLedgers * LEDGER_SECS >= pol.end ? "total" : "weekly";
}

export interface InstalledLimits {
  allowedTrades: number; // bitmask (shared/smartaccount TRADES)
  assets: { asset: "XLM" | "BTC"; maxSizePerFill: number; maxSizePerPeriod: number }[];
  maxPremiumPerFill: number;
  maxPremiumPerPeriod: number;
  periodLedgers: number;
  maxExpiry: number;
  /** the rule's rolling window, shared by every policy on the account (fills of all policies) */
  history?: { ledger: number; asset: "XLM" | "BTC"; size: number; premium: number }[];
  latestLedger?: number;
}

const BIT = { buy_put: 1, sell_covered_call: 8 } as const;

/** Problems that stop activation: the on-chain rule must allow what the policy does. */
export function coverageProblems(pol: Policy, inst: InstalledLimits): string[] {
  const p: string[] = [];
  const req = requiredLimits(pol);
  for (const t of req.trades) if (!(inst.allowedTrades & BIT[t as keyof typeof BIT])) p.push(`on-chain rule does not allow ${t}`);
  if (!inst.assets.some((a) => a.asset === pol.asset)) p.push(`on-chain rule does not allow ${pol.asset}`);
  // the executor never picks an expiry past min(policy end, on-chain max_expiry)
  if (inst.maxExpiry < pol.start + 86400) p.push("on-chain max expiry is less than a day away");
  if (inst.maxPremiumPerPeriod <= 0) p.push("on-chain premium budget is zero");
  return p;
}

/**
 * The market_limits rule one account needs for all its policies together (they share it: the demo account).
 * With any fixed-floor policy the window covers the longest policy, so the premium cap is a total; each policy
 * counts the fills it can make in that window: a fixed put and one tail put, a covered call per week plus one,
 * a rolling put twice a week plus one.
 */
export function accountRuleLimits(policies: Policy[], now: number) {
  const end = Math.max(...policies.map((p) => p.end));
  const long = policies.some(isFixed);
  const periodLedgers = long ? Math.ceil((end + 2 * DAY - now) / LEDGER_SECS) : WEEK_LEDGERS;
  const windowWeeks = (p: Policy) => (long ? weeksBetween(now, p.end) : 1);
  const fills = (p: Policy) => {
    const putFills = p.strategy === "covered_call_weekly" ? 0 : isFixed(p) ? 2 : 2 * windowWeeks(p) + 1;
    const callFills = p.strategy === "protective_put" ? 0 : windowWeeks(p) + 1;
    return putFills + callFills;
  };
  const premium = (p: Policy) => (p.strategy === "covered_call_weekly" ? 0 : isFixed(p) ? p.maxPremiumTotal! : p.maxPremiumPerWeek * (long ? windowWeeks(p) : 2));
  const assets = (["XLM", "BTC"] as const).map((asset) => {
    const ps = policies.filter((p) => p.asset === asset);
    return { asset, max_size_per_fill: Math.max(0, ...ps.map((p) => p.size)), max_size_per_period: ps.reduce((a, p) => a + p.size * fills(p), 0) };
  }).filter((a) => a.max_size_per_fill > 0);
  const premiums = policies.map(premium);
  const total = premiums.reduce((a, x) => a + x, 0);
  return {
    allowed_trades: policies.reduce((b, p) => b | (p.strategy !== "covered_call_weekly" ? 1 : 0) | (p.strategy !== "protective_put" ? 8 : 0), 0),
    assets,
    max_premium_per_fill: Math.max(0, ...premiums),
    max_premium_per_period: total,
    period_ledgers: periodLedgers,
    max_expiry: end + DAY,
    usdc_transfer: { max_per_transfer: Math.max(0, ...premiums), max_per_period: total, period_ledgers: periodLedgers },
  };
}
