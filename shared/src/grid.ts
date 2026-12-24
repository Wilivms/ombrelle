// Expiry and strike grid. Mirrors the market contract's listing rules
// (MarketConfig: 08:00 UTC daily, ≥1 h ahead, ≤ max_horizon_secs ahead).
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
/** The last Friday of its UTC month (a week later is another month). */
export const isLastFriday = (t: number) => isFriday(t) && new Date((t + 7 * DAY) * 1000).getUTCMonth() !== new Date(t * 1000).getUTCMonth();

/** The market's max_horizon_secs (set_config, DECISIONS E19): month-end Fridays two months out. */
export const MAX_HORIZON_SECS = 70 * DAY;
/** Expiries are listed only if they settle and get claimed while the services run: at least this long before the run end. */
export const LIST_MARGIN_SECS = 2 * DAY;

export interface GridOpts {
  /** daily expiries kept listed (the next N days) */
  dailies?: number;
  /** weekly expiries kept listed (the next N Fridays) */
  weeklies?: number;
  /** last expiry allowed (unix): nothing that would settle after the services stop */
  until: number;
  minTimeToExpiry?: number;
  horizon?: number;
}

/**
 * The expiries the keeper keeps listed: the next `dailies` days, the next `weeklies` Fridays,
 * and the last Friday of every month, all at 08:00 UTC, within the on-chain horizon and no later than `until`.
 * Computed from `nowSecs` only: no date is written down.
 */
export function gridExpiries(nowSecs: number, o: GridOpts): number[] {
  const all = listableExpiries(nowSecs, { minTimeToExpiry: o.minTimeToExpiry, horizon: o.horizon ?? MAX_HORIZON_SECS }).filter((t) => t <= o.until);
  const daily = all.slice(0, o.dailies ?? 5);
  const fridays = all.filter(isFriday);
  const weekly = fridays.slice(0, o.weeklies ?? 4);
  const monthly = fridays.filter(isLastFriday);
  return [...new Set([...daily, ...weekly, ...monthly])].sort((a, b) => a - b);
}

/** Last 08:00 UTC expiry time on or before `t`. */
export function lastExpiryTime(t: number): number {
  const d = Math.floor(t / DAY) * DAY + EXPIRY_TIME_OF_DAY;
  return d <= t ? d : d - DAY;
}

/** What the keeper keeps listed (keeper DEFAULT_CONFIG listExpiries / listWeeklies). */
export const GRID_DEFAULTS = { dailies: 5, weeklies: 4 } as const;

/** Last listable expiry for a run that ends at `runUntil` (unix). */
export const listUntil = (runUntil: number) => runUntil - LIST_MARGIN_SECS;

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
/** Ladders for expiries more than LONG_TENOR_SECS away: one standard deviation at 65 days is about ±30 % for XLM, ±15 % for BTC. */
export const LONG_LADDERS: Record<UnderlyingName, Ladder> = {
  XLM: { step: 50_000n, widthBps: 3000n }, // 0.005 USD, ±30 %
  BTC: { step: 50_000_000_000n, widthBps: 2500n }, // 5,000 USD, ±25 %
};
export const LONG_TENOR_SECS = 8 * DAY;

/** Strikes (7 dp) on the ladder step within ±width of spot (7 dp). Always includes the ATM-nearest strike. */
export function strikeLadder(spot7: bigint, ladder: Ladder): bigint[] {
  const lo = (spot7 * (10_000n - ladder.widthBps)) / 10_000n;
  const hi = (spot7 * (10_000n + ladder.widthBps)) / 10_000n;
  const out: bigint[] = [];
  for (let k = ((lo + ladder.step - 1n) / ladder.step) * ladder.step; k <= hi; k += ladder.step) out.push(k);
  if (out.length === 0) out.push(((spot7 + ladder.step / 2n) / ladder.step) * ladder.step);
  return out;
}
