/** Reads one account's loan in a Blend v2 or v2.1 pool (same code). Pure: `call` does the reading (the site's RPC, the agent's, mainnet or testnet). */
import type { Loan } from "./loanguard.ts";

/** Arguments are addresses; `asset` is SEP-40's `Asset::Stellar(address)`. */
export type Call = (contract: string, fn: string, arg?: { address: string } | { asset: string }) => Promise<any>;

export interface PoolLoan extends Loan {
  pool: string;
  /** what is owed in assets other than XLM, USD */
  owed: number;
  /** XLM's price for this pool */
  price: number;
  /** what is owed, asset by asset (units), and Blend's factor on each */
  debts: { asset: string; amount: number; factor: number }[];
}

/** The account's loan in this pool, or null when it has none backed by XLM. */
export async function poolLoan(call: Call, pool: string, account: string, xlm: string): Promise<PoolLoan | null> {
  const p = await call(pool, "get_positions", { address: account });
  const owes = Object.entries<bigint>(p.liabilities);
  const posted = Object.entries<bigint>(p.collateral);
  if (!owes.length || !posted.length) return null;
  const [{ oracle }, assets] = await Promise.all([call(pool, "get_config"), call(pool, "get_reserve_list")]);
  const decimals = await call(oracle, "decimals");
  const reserve = async (i: string) => {
    const asset: string = assets[Number(i)];
    const [r, quoted] = await Promise.all([call(pool, "get_reserve", { address: asset }), call(oracle, "lastprice", { asset })]);
    if (!quoted) throw new Error("Blend has no price for one of this loan's assets right now.");
    return { asset, price: Number(quoted.price) / 10 ** decimals, r, unit: 10 ** (r.config.decimals + 12) };
  };
  const out: PoolLoan = { pool, price: 0, owed: 0, xlm: 0, weight: 0, debt: 0, other: 0, debts: [] };
  let xlmCounted = 0;
  for (const [i, n] of posted) {
    const { asset, price, r, unit } = await reserve(i);
    const amount = (Number(n) * Number(r.data.b_rate)) / unit;
    const counted = (amount * r.config.c_factor) / 1e7;
    if (asset === xlm) ((out.xlm = amount), (out.price = price), (xlmCounted = counted));
    else out.other += counted * price;
  }
  for (const [i, n] of owes) {
    const { asset, price, r, unit } = await reserve(i);
    const amount = (Number(n) * Number(r.data.d_rate)) / unit;
    const factor = r.config.l_factor / 1e7;
    if (asset === xlm) xlmCounted -= amount / factor;
    else ((out.owed += amount * price), (out.debt += (amount / factor) * price));
    out.debts.push({ asset, amount, factor });
  }
  if (!out.xlm || out.debt <= 0) return null;
  out.weight = xlmCounted / out.xlm;
  return out;
}
