/** Covering a loan taken against XLM: when it is liquidated, and the put that prevents it. Loans are read from Blend on MAINNET, read-only. */
import { bestPrice, strikesFor, type Series } from "./options.ts";

/** A loan as Blend sees it, in USD: XLM counts for `weight` of its price, debts for more than they are worth. */
export interface Loan {
  /** XLM posted as collateral */
  xlm: number;
  /** share of XLM's price that counts (net of any XLM owed) */
  weight: number;
  /** what is owed in other assets, after Blend's factor */
  debt: number;
  /** other collateral, after Blend's factor */
  other: number;
}
/** Blend Fixed v2.1's factors for XLM collateral and USDC debt (read 2026-12-26, docs/blend-xlm.md). */
export const FACTORS = { xlm: 0.75, usdc: 0.95 };
export const typedLoan = (xlm: number, usdc: number): Loan => ({ xlm, weight: FACTORS.xlm, debt: usdc / FACTORS.usdc, other: 0 });

/** Collateral over debt at an XLM price; under 1 the loan can be liquidated. `paid` is USDC used to repay it. */
export const health = (l: Loan, price: number, paid = 0) =>
  l.debt - paid <= 0 ? Infinity : (l.xlm * l.weight * price + l.other) / (l.debt - paid);
/** The XLM price at which the loan can be liquidated. Null when a fall of XLM alone never does it. */
export function liquidationPrice(l: Loan): number | null {
  const per = l.xlm * l.weight;
  return per > 0 && l.debt > l.other ? (l.debt - l.other) / per : null;
}
/**
 * How much XLM a put must cover to keep the loan healthy however low XLM is at expiry, its payout used to repay.
 * With a strike at or above the liquidation price, the worst case is a price of zero: size x strike must then pay the debt.
 */
export const coverSize = (l: Loan, strike: number) => (l.debt - l.other) / strike;

/** The cheapest put of a date that covers the loan. Strikes under the liquidation price would pay too late. */
export function coverPut(series: Series[], expiry: number, l: Loan): { put: Series; size: number; cost: number } | null {
  const from = liquidationPrice(l);
  if (from === null) return null;
  const chain = strikesFor(series, "XLM", "protect", expiry);
  const all = chain.flatMap((put) => {
    const best = put.strike >= from && bestPrice(chain, put, "protect");
    if (!best) return [];
    const size = Math.ceil(coverSize(l, put.strike));
    return [{ put, size, cost: size * best.price }];
  });
  return all.sort((a, b) => a.cost - b.cost)[0] ?? null;
}
