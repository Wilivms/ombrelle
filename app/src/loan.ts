/** Covering a loan taken against XLM: when it is liquidated, and the put that prevents it. Loans are read from Blend on MAINNET, read-only. */
import { coverSize, liquidationPrice, type Loan } from "../../shared/src/loanguard.ts";
import { bestPrice, strikesFor, type Series } from "./options.ts";

export * from "../../shared/src/loanguard.ts";

/** Blend Fixed v2.1's factors for XLM collateral and USDC debt (read 2026-12-26, docs/blend-xlm.md). */
export const FACTORS = { xlm: 0.75, usdc: 0.95 };
export const typedLoan = (xlm: number, usdc: number): Loan => ({ xlm, weight: FACTORS.xlm, debt: usdc / FACTORS.usdc, other: 0 });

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
