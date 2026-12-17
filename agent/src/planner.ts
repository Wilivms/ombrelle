// Pure decision logic: given a policy and the account's current positions,
// which trades to request now. No I/O; every decision carries its reason.
import type { Policy } from "./policy.ts";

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
}

export interface Plan {
  legs: Leg[];
  skipped: string[];
}

export const MIN_TENOR = 12 * 3600; // don't open anything expiring within 12 h
export const MIN_SIZE = { XLM: 10, BTC: 0.0001 } as const;

export interface PlanInput {
  policy: Policy;
  now: number;
  spot: number;
  series: SeriesInfo[]; // live listed series of the policy asset
  positions: PositionInfo[]; // open positions of the account (any)
  maxExpiry: number; // on-chain rule A max_expiry
  maxSizePerFill: number; // on-chain rule A, per asset
  xlmFree: number; // XLM in the account (covered-call collateral)
}

function eligibleExpiries(inp: PlanInput): number[] {
  const last = Math.min(inp.policy.end, inp.maxExpiry);
  return [...new Set(inp.series.map((s) => s.expiry))].filter((e) => e >= inp.now + MIN_TENOR && e <= last).sort((a, b) => a - b);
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

  if (p.strategy !== "covered_call_weekly") {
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
