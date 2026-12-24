// What a draft policy costs at today's prices, before the owner signs anything: the same legs and expiries the
// executor would pick now (planner), quoted by every maker. The message says plainly whether the weekly budget
// covers it, and which budget applies when the user gave none.
import type { Chain } from "./chainio.ts";
import { budgetSource, DEFAULTS, isFixed, type DraftPolicy, type Holdings, type Policy } from "./policy.ts";
import { floorHorizon, pickBest, plan, type Offer } from "./planner.ts";
import { lastExpiryTime } from "../../shared/src/grid.ts";
import type { Listing } from "./ondemand.ts";
import { noLaterExpiry } from "./restate.ts";

const fmt = (x: number) => x.toFixed(7);
const DAY = 86_400;

export interface Indicative {
  quoted_at: string;
  legs: { side: "buy" | "sell"; type: string; size: string; series: number | null; expiry_iso: string | null; maker: string | null; premium_usdc: string | null; per_week_usdc: string | null; note?: string }[];
  /** what the bought legs cost per week at today's prices (null: no price) */
  weekly_cost_usdc: string | null;
  /** what the sold legs earn per week at today's prices */
  weekly_income_usdc: string | null;
  /** the premium of the first purchase the agent would make now */
  first_purchase_usdc: string | null;
  /** rolling policies and covered calls: the weekly budget. Fixed floors: the total budget (kept for old clients) */
  budget_per_week_usdc: string;
  budget_source: "stated" | "stated_weekly" | "default";
  /** true: the budget covers the first purchase and the weekly cost; false: it doesn't; null: no price right now */
  covers: boolean | null;
  /** fixed floors only (null otherwise) */
  total_cost_usdc?: string | null;
  budget_total_usdc?: string | null;
  floor?: Floor | null;
  /** fixed floors with no stated budget: how the default total was set (null when a budget was stated) */
  default_budget?: DefaultBudget | null;
}

/**
 * The default total of a fixed floor with no stated budget. `live_quote`: today's best quote for the floor put, plus
 * an estimate of the tail put if one will be bought, plus DEFAULT_MARGIN for price moves before the fill, capped at
 * the account's USDC. `one_percent_week`: nobody quoted, so the old rule (1 % of the protected value a week) applies.
 */
export interface DefaultBudget {
  rule: "live_quote" | "one_percent_week";
  quote_usdc: string | null;
  tail_estimate_usdc: string | null;
  margin_pct: number | null;
  /** what the rule asks for before the balance cap */
  wanted_usdc: string | null;
  balance_usdc: string;
  capped_by_balance: boolean;
}

/** Margin over today's quote for a default budget (DECISIONS E20): about a 2-sigma one-day XLM move through the put's delta. */
export const DEFAULT_MARGIN = 0.25;

/**
 * The default total for a fixed floor, from today's price: null when no maker quoted the floor put (the caller keeps
 * the 1 %-a-week rule). The tail put (bought at the same strike once later expiries are listed) is estimated from the
 * floor quote by the square root of time: a put's value at a given strike grows roughly with the square root of its
 * tenor.
 */
export function liveDefaultBudget(p: Indicative, now: number, usdc: number): { total: number; basis: DefaultBudget } | null {
  const f = p.floor;
  if (!f || f.total_cost_usdc == null) return null;
  const q = Number(f.total_cost_usdc);
  const floorDays = Math.max((f.holds_until - now) / DAY, 1 / 24);
  const u = f.uncovered;
  const tail = u?.rule === "tail_put" && u.tail_until_iso ? q * Math.sqrt(Math.max(0, Date.parse(u.tail_until_iso) / 1000 - f.holds_until) / DAY / floorDays) : 0;
  const wanted = Math.ceil((q + tail) * (1 + DEFAULT_MARGIN) * 100) / 100;
  const balance = Math.floor(usdc * 100) / 100;
  const total = Math.min(wanted, balance);
  return {
    total,
    basis: { rule: "live_quote", quote_usdc: fmt(q), tail_estimate_usdc: tail > 0 ? fmt(tail) : null, margin_pct: DEFAULT_MARGIN * 100, wanted_usdc: fmt(wanted), balance_usdc: fmt(balance), capped_by_balance: total < wanted },
  };
}

/** Apply a default total to the policy and its pricing (the same figures the rule to sign is built from). */
export function applyDefaultBudget(p: Indicative, policy: Policy, total: number, basis: DefaultBudget): Indicative {
  policy.maxPremiumTotal = total;
  policy.maxPremiumPerWeek = total;
  const t = fmt(total);
  const cost = p.total_cost_usdc == null ? null : Number(p.total_cost_usdc);
  return {
    ...p, budget_per_week_usdc: t, budget_total_usdc: t, default_budget: basis,
    covers: cost === null ? null : cost <= total + 1e-9,
    floor: p.floor ? { ...p.floor, budget_total_usdc: t } : p.floor,
  };
}

/** The fixed floor of a put policy, what /intent returns as `protection`. */
export interface Floor {
  /** the put strike: what each unit is worth at least at expiry, in USD */
  floor_usd: string;
  floor_pct_of_spot: string;
  size: string;
  /** floor × size */
  protected_value_usd: string;
  /** the floor holds until this expiry (08:00 UTC) */
  holds_until: number;
  holds_until_iso: string;
  series: number;
  /** the one premium, paid once (null: no quote right now) */
  total_cost_usdc: string | null;
  budget_total_usdc: string;
  /** days between the floor's expiry and the policy end, and what happens to them */
  uncovered: { from_iso: string; to_iso: string; days: string; rule: "tail_put" | "not_covered"; tail_until_iso: string | null; last_listable_iso: string } | null;
}

/**
 * What happens between the floor's expiry and the policy end (DECISIONS E19). Options expire at 08:00 UTC, so a floor
 * that holds until 08:00 on the end date covers it: the hours after that are not a gap (E21).
 */
export function uncoveredDays(holdsUntil: number, end: number, listUntil: number): Floor["uncovered"] {
  if (holdsUntil >= lastExpiryTime(end)) return null;
  // a later expiry the keeper can still list before the policy ends (it lists nothing after listUntil)
  const tail = lastExpiryTime(Math.min(end, listUntil));
  return {
    from_iso: new Date(holdsUntil * 1000).toISOString(), to_iso: new Date(end * 1000).toISOString(), days: ((end - holdsUntil) / DAY).toFixed(1),
    rule: tail > holdsUntil ? "tail_put" : "not_covered", tail_until_iso: tail > holdsUntil ? new Date(tail * 1000).toISOString() : null,
    last_listable_iso: new Date(Math.min(listUntil, end) * 1000).toISOString(),
  };
}

/** Pause between two asks for an option listed seconds ago: a maker's RPC node can be a ledger behind. */
export const FRESH_RETRY = { tries: 3, ms: 600 };

/** Quote one series. One listed by this very request is asked again while a maker answers that it doesn't know it yet. */
async function quoteSeries(chain: Chain, req: Parameters<Chain["quote"]>[0], fresh: boolean) {
  for (let i = 1; ; i++) {
    const agg = await chain.quote(req);
    if (!fresh || i >= FRESH_RETRY.tries || !agg.dropped.some((d) => d.kind === "rejected" && d.reason.startsWith("unknown_series"))) return agg;
    await new Promise((r) => setTimeout(r, FRESH_RETRY.ms));
  }
}

export async function indicativePricing(chain: Chain, policy: Policy, draft: DraftPolicy, holdings: Holdings, spot: number, now: number, listUntil = Infinity, seriesIn?: Awaited<ReturnType<Chain["series"]>>, freshSeries: number | null = null): Promise<Indicative> {
  const series = seriesIn ?? (await chain.series(policy.asset));
  const pl = plan({ policy, now, spot, series, positions: [], maxExpiry: policy.end, maxSizePerFill: policy.size, xlmFree: holdings.XLM, listUntil });
  const legs: Indicative["legs"] = [];
  let floor: Floor | null = null;
  let cost: number | null = 0;
  let income: number | null = 0;
  let first: number | null = null;
  for (const leg of pl.legs) {
    const offers: (Offer & { maker: string })[] = [];
    for (const s of leg.candidates) {
      try {
        const agg = await quoteSeries(chain, { instrument: { type: leg.type, legs: [s.id] }, side: leg.side, size: leg.size.toFixed(7).replace(/\.?0+$/, "") }, s.id === freshSeries);
        if (agg.winner) offers.push({ series: s, premium: Number(agg.winner.premium), maker: agg.winner.makerName });
      } catch {
        /* one series without a quote doesn't stop the others */
      }
    }
    const best = pickBest(leg, offers, now);
    const base = { side: leg.side, type: leg.type, size: fmt(leg.size) };
    if (leg.fixed) {
      const s0 = leg.candidates[0];
      floor = {
        floor_usd: fmt(s0.strike), floor_pct_of_spot: ((s0.strike / spot) * 100).toFixed(1), size: fmt(leg.size), protected_value_usd: (s0.strike * leg.size).toFixed(2),
        holds_until: s0.expiry, holds_until_iso: new Date(s0.expiry * 1000).toISOString(), series: s0.id,
        total_cost_usdc: best ? fmt(best.premium) : null, budget_total_usdc: fmt(policy.maxPremiumTotal!),
        uncovered: uncoveredDays(s0.expiry, policy.end, floorHorizon(policy.end, policy.end, listUntil)),
      };
    }
    if (!best) {
      legs.push({ ...base, series: null, expiry_iso: null, maker: null, premium_usdc: null, per_week_usdc: null, note: "no maker quoted it right now" });
      if (leg.side === "buy") cost = null;
      else income = null;
      continue;
    }
    const perWeek = (best.premium / Math.max((best.series.expiry - now) / DAY, 1 / 24)) * 7;
    legs.push({ ...base, series: best.series.id, expiry_iso: new Date(best.series.expiry * 1000).toISOString(), maker: best.maker, premium_usdc: fmt(best.premium), per_week_usdc: fmt(perWeek) });
    if (leg.side === "buy") {
      if (cost !== null) cost += perWeek;
      first = (first ?? 0) + best.premium;
    } else if (income !== null) income += perWeek;
  }
  for (const s of pl.skipped) legs.push({ side: "buy", type: "-", size: "0", series: null, expiry_iso: null, maker: null, premium_usdc: null, per_week_usdc: null, note: s });
  const budget = policy.maxPremiumPerWeek;
  const buys = pl.legs.some((l) => l.side === "buy");
  const fixed = isFixed(policy);
  // a fixed floor is paid once: the budget is a total and must cover the one premium
  const covers = !buys ? true : cost === null || first === null ? null : fixed ? first <= policy.maxPremiumTotal! + 1e-9 : first <= budget + 1e-9 && cost <= budget + 1e-9;
  return {
    quoted_at: new Date(now * 1000).toISOString(),
    legs,
    weekly_cost_usdc: buys ? (cost === null ? null : fmt(cost)) : fmt(0),
    weekly_income_usdc: pl.legs.some((l) => l.side === "sell") ? (income === null ? null : fmt(income)) : null,
    first_purchase_usdc: first === null ? null : fmt(first),
    budget_per_week_usdc: fmt(budget),
    budget_source: budgetSource(draft),
    covers,
    total_cost_usdc: fixed ? (first === null ? null : fmt(first)) : null,
    budget_total_usdc: fixed ? fmt(policy.maxPremiumTotal!) : null,
    floor: fixed ? floor : null,
  };
}

const n2 = (s: string | null) => (s === null ? "?" : Number(s).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }));

/**
 * The model's sentence, with any claim that there is no budget corrected, followed by facts from code: the budget
 * that applies and whether today's prices fit in it.
 */
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function describe(modelMessage: string, p: Indicative, asset = "XLM", listing: Listing | null = null): string {
  if (p.budget_total_usdc != null) return describeFixed(modelMessage, p, asset, listing);
  const b = n2(p.budget_per_week_usdc);
  const budgetPhrase = `a weekly premium budget of ${b} USDC`;
  let msg = modelMessage
    .replace(/\b(?:with |and )?(?:no|without (?:a|any)) (?:weekly )?(?:premium )?(?:cap|limit|budget)\b/gi, (m) => `${/^and /i.test(m) ? "and " : /^with /i.test(m) ? "with " : ""}${budgetPhrase}`)
    .replace(/\bunlimited (?:premium|budget)\b/gi, budgetPhrase)
    .trim();
  if (msg && !/[.!?]$/.test(msg)) msg += ".";
  const parts = [msg];
  parts.push(p.budget_source === "default"
    ? `Budget: ${b} USDC a week, the default (${DEFAULTS.budgetPctPerWeek * 100} % of the protected value); give me a number to change it.`
    : `Budget: ${b} USDC a week.`);
  if (p.covers === true && p.weekly_cost_usdc !== null && Number(p.weekly_cost_usdc) > 0)
    parts.push(`At today's prices the protection costs about ${n2(p.weekly_cost_usdc)} USDC a week (first purchase ${n2(p.first_purchase_usdc)} USDC): the budget covers it.`);
  else if (p.covers === false)
    parts.push(`At today's prices the protection costs about ${n2(p.weekly_cost_usdc)} USDC a week (first purchase ${n2(p.first_purchase_usdc)} USDC): the budget does not cover it, so the agent would buy nothing until prices fall or you raise the budget.`);
  else if (p.covers === null) parts.push("I could not get a price right now, so I can't tell yet whether the budget covers it.");
  if (p.weekly_income_usdc !== null) parts.push(`Selling the covered call would earn about ${n2(p.weekly_income_usdc)} USDC a week at today's prices.`);
  return parts.join(" ");
}

/** The message for a fixed floor: the floor in USD, the date it holds until, the one cost, the total budget, and the uncovered days. */
function describeFixed(modelMessage: string, p: Indicative, asset: string, listing: Listing | null): string {
  const total = n2(p.budget_total_usdc!);
  let msg = modelMessage
    .replace(/\b(?:with |and )?(?:no|without (?:a|any)) (?:weekly |total )?(?:premium )?(?:cap|limit|budget)\b/gi, (m) => `${/^and /i.test(m) ? "and " : /^with /i.test(m) ? "with " : ""}a total premium budget of ${total} USDC`)
    .replace(/\bunlimited (?:premium|budget)\b/gi, `a total premium budget of ${total} USDC`)
    .trim();
  if (msg && !/[.!?]$/.test(msg)) msg += ".";
  const parts = [msg];
  const f = p.floor;
  const px = (x: string) => Number(x).toLocaleString("en-US", { maximumFractionDigits: 7 });
  const fallback = listing?.status === "fallback" ? `I could not add an option at ${px(listing.strike_usd)} USD expiring on ${day(listing.expiry_iso)} just now (${listing.reason})` : null;
  if (!f) {
    if (fallback) parts.push(`${fallback}.`);
    parts.push(`No put is listed yet at or below the protection level before the end date, so there is no floor to offer right now (budget ${total} USDC in total).`);
    return parts.join(" ");
  }
  if (fallback) parts.push(`${fallback}, so the floor uses the closest one already listed.`);
  parts.push(`Floor: ${px(f.floor_usd)} USD per ${asset} (${f.floor_pct_of_spot} % of today's price) on ${px(f.size)} ${asset}, ${n2(f.protected_value_usd)} USD in all, held until ${day(f.holds_until_iso)} 08:00 UTC by one put bought now. The floor never moves: the agent does not roll it to a lower strike.`);
  const db = p.default_budget;
  if (p.budget_source !== "default") parts.push(`Budget: ${total} USDC in total.`);
  else if (db?.rule === "live_quote") {
    const tail = db.tail_estimate_usdc ? `, about ${n2(db.tail_estimate_usdc)} USDC for the later put at the same strike` : "";
    parts.push(`Budget: ${total} USDC in total, set from today's best quote (${n2(db.quote_usdc)} USDC${tail}) plus ${db.margin_pct} % in case the price moves before the agent buys; give me a number to change it.`);
    if (db.capped_by_balance) parts.push(`The account holds ${n2(db.balance_usdc)} USDC, less than the ${n2(db.wanted_usdc)} this would need, so the budget is capped at what it holds.`);
  } else parts.push(`Budget: ${total} USDC in total, the default (what ${DEFAULTS.budgetPctPerWeek * 100} % of the protected value a week allows over the period, since no maker quoted it just now); give me a number to change it.`);
  if (p.covers === true) parts.push(`At today's prices it costs ${n2(f.total_cost_usdc)} USDC, paid once: the budget covers it.`);
  else if (p.covers === false && db?.capped_by_balance) parts.push(`At today's prices it costs ${n2(f.total_cost_usdc)} USDC, paid once, more than the account holds: add USDC or protect less.`);
  else if (p.covers === false) parts.push(`At today's prices it costs ${n2(f.total_cost_usdc)} USDC, paid once: the budget does not cover it, so the agent would buy nothing until the price falls or you raise the budget.`);
  else parts.push("I could not get a price right now, so I can't tell yet whether the budget covers it.");
  if (f.uncovered?.rule === "not_covered")
    parts.push(`From ${day(f.uncovered.from_iso)} 08:00 UTC to the end date (${f.uncovered.days} days) there is no floor: ${noLaterExpiry(f.holds_until)}.`);
  else if (f.uncovered?.rule === "tail_put")
    parts.push(`From ${day(f.uncovered.from_iso)} 08:00 UTC to the end date (${f.uncovered.days} days) the agent buys further puts at the same strike as later expiries are listed, up to ${day(f.uncovered.tail_until_iso!)}, while what is left of the budget covers them; otherwise those days have no floor.`);
  if (p.weekly_income_usdc !== null) parts.push(`Selling the covered call would earn about ${n2(p.weekly_income_usdc)} USDC a week at today's prices; it is rolled weekly.`);
  return parts.join(" ");
}
