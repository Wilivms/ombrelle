// What a draft policy costs at today's prices, before the owner signs anything: the same legs and expiries the
// executor would pick now (planner), quoted by every maker. The message says plainly whether the weekly budget
// covers it, and which budget applies when the user gave none.
import type { Chain } from "./chainio.ts";
import { DEFAULTS, type DraftPolicy, type Holdings, type Policy } from "./policy.ts";
import { pickBest, plan, type Offer } from "./planner.ts";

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
  budget_per_week_usdc: string;
  budget_source: "stated" | "default";
  /** true: the budget covers the first purchase and the weekly cost; false: it doesn't; null: no price right now */
  covers: boolean | null;
}

export async function indicativePricing(chain: Chain, policy: Policy, draft: DraftPolicy, holdings: Holdings, spot: number, now: number): Promise<Indicative> {
  const series = await chain.series(policy.asset);
  const pl = plan({ policy, now, spot, series, positions: [], maxExpiry: policy.end, maxSizePerFill: policy.size, xlmFree: holdings.XLM });
  const legs: Indicative["legs"] = [];
  let cost: number | null = 0;
  let income: number | null = 0;
  let first: number | null = null;
  for (const leg of pl.legs) {
    const offers: (Offer & { maker: string })[] = [];
    for (const s of leg.candidates) {
      try {
        const agg = await chain.quote({ instrument: { type: leg.type, legs: [s.id] }, side: leg.side, size: leg.size.toFixed(7).replace(/\.?0+$/, "") });
        if (agg.winner) offers.push({ series: s, premium: Number(agg.winner.premium), maker: agg.winner.makerName });
      } catch {
        /* one series without a quote doesn't stop the others */
      }
    }
    const best = pickBest(leg, offers, now);
    const base = { side: leg.side, type: leg.type, size: fmt(leg.size) };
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
  const covers = !buys ? true : cost === null || first === null ? null : first <= budget + 1e-9 && cost <= budget + 1e-9;
  return {
    quoted_at: new Date(now * 1000).toISOString(),
    legs,
    weekly_cost_usdc: buys ? (cost === null ? null : fmt(cost)) : fmt(0),
    weekly_income_usdc: pl.legs.some((l) => l.side === "sell") ? (income === null ? null : fmt(income)) : null,
    first_purchase_usdc: first === null ? null : fmt(first),
    budget_per_week_usdc: fmt(budget),
    budget_source: draft.max_premium_per_week_usdc == null ? "default" : "stated",
    covers,
  };
}

const n2 = (s: string | null) => (s === null ? "?" : Number(s).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }));

/**
 * The model's sentence, with any claim that there is no budget corrected, followed by facts from code: the budget
 * that applies and whether today's prices fit in it.
 */
export function describe(modelMessage: string, p: Indicative): string {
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
