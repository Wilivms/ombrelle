// Expiry grid shared by the scripts, keeper and quoter UI: daily expiries at
// 08:00 UTC, listable from `minTimeToExpiry` ahead up to `horizon` ahead.
// Mirrors the market contract's checks (MarketConfig defaults).
export const EXPIRY_TIME_OF_DAY = 8 * 3600;
export const DAY = 86_400;

/** Grid expiries (unix seconds) that list_series accepts at `nowSecs`. */
export function listableExpiries(nowSecs, { minTimeToExpiry = 3600, horizon = 35 * DAY } = {}) {
  const out = [];
  let t = Math.floor(nowSecs / DAY) * DAY + EXPIRY_TIME_OF_DAY;
  while (t < nowSecs + minTimeToExpiry) t += DAY;
  for (; t <= nowSecs + horizon; t += DAY) out.push(t);
  return out;
}

/** The next grid expiry that can still be listed. */
export const nextExpiry = (nowSecs, opts) => listableExpiries(nowSecs, opts)[0];
