// Hosted makers (DECISIONS E24): the rules an owner signs for, as the service that runs them defines them
// (quoter/src/ombrelle_quoter/hosted.py checks them again; its limits are the ones that count).
import * as z from "zod/v4";

export const HOSTED_LABEL = "owner's rules and funds, hosted by Ombrelle";
export const HOSTED_OPERATOR = "hosted by Ombrelle";
/** moved out of the vault by the first join_as_maker, given back by leave_as_maker (MAKER_MIN_USDC) */
export const BOND_USDC = 100;

export const RULE_LIMITS = {
  vol_markup_pct: [-30, 200], half_spread_pct: [1, 50], max_quote_usdc: [1, 100_000], max_in_use_usdc: [1, 1_000_000], max_tenor_days: [1, 70],
} as const;

export const RulesSchema = z.strictObject({
  assets: z.array(z.enum(["XLM", "BTC"])),
  instruments: z.array(z.enum(["Put", "CoveredCall", "CallSpread", "PutSpread"])),
  sides: z.array(z.enum(["sell", "buy"])),
  vol_markup_pct: z.number(),
  half_spread_pct: z.number(),
  max_quote_usdc: z.number(),
  max_in_use_usdc: z.number(),
  max_tenor_days: z.number(),
  paused: z.boolean(),
});
export type Rules = z.infer<typeof RulesSchema>;

/** Why these rules can't run, in words. Empty = fine. */
export function ruleProblems(r: Rules): string[] {
  const out: string[] = [];
  for (const [k, [lo, hi]] of Object.entries(RULE_LIMITS) as [keyof typeof RULE_LIMITS, readonly [number, number]][])
    if (!Number.isInteger(r[k]) || r[k] < lo || r[k] > hi) out.push(`${k} must be a whole number from ${lo} to ${hi}`);
  if (!r.assets.length || !r.instruments.length || !r.sides.length) out.push("at least one asset, one instrument and one side");
  if (r.instruments.includes("CoveredCall") && !r.sides.includes("buy")) out.push("a hosted maker holds USDC only: it can buy covered calls, not write them");
  if (r.instruments.every((i) => i === "CoveredCall") && r.assets.every((a) => a === "BTC")) out.push("covered calls exist on XLM only");
  if (r.max_quote_usdc > r.max_in_use_usdc) out.push("max_quote_usdc is more than max_in_use_usdc");
  return out;
}

const NAMES = { Put: "puts", CoveredCall: "covered calls", CallSpread: "call spreads", PutSpread: "put spreads" } as const;
const and = (x: string[]) => (x.length < 2 ? x.join("") : `${x.slice(0, -1).join(", ")} and ${x.at(-1)}`);

/** The rules in one plain paragraph, written by code: what the owner reads before signing is never the model's own words. */
export function describeRules(r: Rules): string {
  const did = and([...r.sides].sort().reverse().map((s) => (s === "sell" ? "sells" : "buys")));
  const markup = r.vol_markup_pct === 0 ? "at our reference volatility" : `at ${Math.abs(r.vol_markup_pct)} % ${r.vol_markup_pct > 0 ? "more cautious" : "more generous"} volatility than our reference`;
  return `${r.paused ? "Paused. " : ""}Your maker ${did} ${and(r.instruments.map((i) => NAMES[i]))} on ${and(r.assets)}, ${markup}, with a ${r.half_spread_pct} % margin on the price. ` +
    `At most ${r.max_quote_usdc} USDC per quote and ${r.max_in_use_usdc} USDC in use, for options of up to ${r.max_tenor_days} day${r.max_tenor_days === 1 ? "" : "s"}.`;
}
