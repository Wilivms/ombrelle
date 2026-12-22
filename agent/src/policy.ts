// Protection policies: the LLM output schema (what Claude may return), the
// validated policy the executor runs, and the on-chain limits a policy needs.
// The LLM only proposes; limits are enforced by the smart-account policy
// contracts (MarketLimitsPolicy rule A, TransferToPolicy rules B/C).
import * as z from "zod/v4";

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
  maxPremiumPerWeek: number; // USDC
  sentence: string;
}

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
  const budget = d.max_premium_per_week_usdc ?? Math.max(1, Math.round(notional * DEFAULTS.budgetPctPerWeek * 100) / 100);
  if (!(budget > 0)) p.push("weekly premium budget must be positive");
  if (wantsPut && budget > holdings.USDC) p.push(`weekly premium budget ${budget} USDC exceeds the account's ${holdings.USDC} USDC`);
  if (p.length) throw new PolicyRejected(p);
  return { strategy: d.strategy, asset: d.asset, size, putStrikePct: putPct, callStrikePct: callPct, start: Math.floor(now), end, maxPremiumPerWeek: budget, sentence };
}

/** On-chain limits (rule A) this policy needs, as plain numbers. */
export function requiredLimits(pol: Policy) {
  return {
    trades: [...(pol.strategy !== "covered_call_weekly" ? ["buy_put"] : []), ...(pol.strategy !== "protective_put" ? ["sell_covered_call"] : [])],
    asset: pol.asset,
    maxExpiry: pol.end,
    premiumPerWeek: pol.maxPremiumPerWeek,
  };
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
