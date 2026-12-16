// Expiry and strike grid. Mirrors the market contract's listing rules
// (MarketConfig defaults: 08:00 UTC daily, ≥1 h and ≤35 days ahead).
export const DAY = 86_400;
export const EXPIRY_TIME_OF_DAY = 8 * 3600;
export const UNDERLYINGS = { XLM: 0, BTC: 1 } as const;
export type UnderlyingName = keyof typeof UNDERLYINGS;
export const underlyingName = (u: number): UnderlyingName => (u === 0 ? "XLM" : "BTC");

/** Grid expiries (unix seconds) that list_series accepts at `nowSecs`. */
export function listableExpiries(nowSecs: number, { minTimeToExpiry = 3600, horizon = 35 * DAY } = {}): number[] {
  const out: number[] = [];
  let t = Math.floor(nowSecs / DAY) * DAY + EXPIRY_TIME_OF_DAY;
  while (t < nowSecs + minTimeToExpiry) t += DAY;
  for (; t <= nowSecs + horizon; t += DAY) out.push(t);
  return out;
}

export const nextExpiry = (nowSecs: number, opts?: { minTimeToExpiry?: number; horizon?: number }) =>
  listableExpiries(nowSecs, opts)[0];

export const isFriday = (t: number) => new Date(t * 1000).getUTCDay() === 5;

export interface Ladder {
  /** listing step in 7-dp USD (a multiple of the on-chain strike tick) */
  step: bigint;
  /** half-width of the ladder around spot, in basis points */
  widthBps: bigint;
}

export const DEFAULT_LADDERS: Record<UnderlyingName, Ladder> = {
  XLM: { step: 50_000n, widthBps: 1500n }, // 0.005 USD, ±15 %
  BTC: { step: 20_000_000_000n, widthBps: 1000n }, // 2,000 USD, ±10 %
};

/** Strikes (7 dp) on the ladder step within ±width of spot (7 dp). Always includes the ATM-nearest strike. */
export function strikeLadder(spot7: bigint, ladder: Ladder): bigint[] {
  const lo = (spot7 * (10_000n - ladder.widthBps)) / 10_000n;
  const hi = (spot7 * (10_000n + ladder.widthBps)) / 10_000n;
  const out: bigint[] = [];
  for (let k = ((lo + ladder.step - 1n) / ladder.step) * ladder.step; k <= hi; k += ladder.step) out.push(k);
  if (out.length === 0) out.push(((spot7 + ladder.step / 2n) / ladder.step) * ladder.step);
  return out;
}
