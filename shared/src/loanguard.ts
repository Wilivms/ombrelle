/**
 * A loan taken against XLM, the put that covers it, and what the loan guard does (docs/loan-guard.md). Shared by the
 * site, which works out what to sign, and the agent, which acts on it. Pure: no network, no SDK.
 */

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

/** Collateral over debt at an XLM price; under 1 the loan can be liquidated. `paid` is taken off the debt, USD. */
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

/**
 * The guard's settings, compared on XLM's prices since 2019 (docs/replay-loans.md). A put that only covers its own
 * expiry is worth too little to be sold early, hence a higher strike and a bigger size.
 */
export const GUARD = {
  /** the strike is at least this far above the liquidation price */
  strikeOver: 0.1,
  /** times `coverSize` */
  size: 1.5,
  /** the agent acts when the loan's health falls to this */
  trigger: 1.01,
  /** and sells just enough of the put to bring it back to this */
  target: 1.03,
  /** the contract refuses any sale while XLM is above the liquidation price times this: room for interest */
  signedTrigger: 1.03,
  /** and any sale under this share of what the put would pay at the oracle's price */
  minIntrinsicBps: 8000,
  /** the smallest size the market trades, XLM */
  minSize: 10,
} as const;

/** The cheapest listed put that lets the guard work, and how much of it to buy. `cost` is what one XLM of a put costs. */
export function guardPut<P extends { strike: number }>(
  puts: P[], l: Loan, cost: (p: P) => number | null,
): { put: P; size: number; cost: number } | null {
  const at = liquidationPrice(l);
  if (at === null) return null;
  const all = puts.flatMap((put) => {
    const each = put.strike >= at * (1 + GUARD.strikeOver) - 1e-9 ? cost(put) : null;
    if (each === null) return [];
    const size = Math.max(GUARD.minSize, Math.ceil(GUARD.size * coverSize(l, put.strike)));
    return [{ put, size, cost: size * each }];
  });
  return all.sort((a, b) => a.cost - b.cost)[0] ?? null;
}

/** USDC to repay at `price` for the loan's health to reach `target`. `factor`: what 1 USDC of debt counts, inverted (0.95). */
export const usdcToReach = (l: Loan, price: number, target: number, factor: number) =>
  Math.max(0, (l.debt - (l.xlm * l.weight * price + l.other) / target) * factor);

/** What the agent sees of one guarded loan. USDC amounts are plain numbers. */
export interface GuardView {
  now: number;
  expiry: number;
  loan: Loan | null; // null: nothing owed any more
  /** USDC owed, and Blend's factor on it */
  owed: number;
  factor: number;
  price: number;
  /** a liquidation auction is open on this loan */
  liquidating: boolean;
  /** units of the put still on the account, and of those the guard may still sell */
  held: number;
  sellable: number;
  /** USDC the put earned and the contract lets the agent repay with */
  available: number;
  /** USDC on the account */
  balance: number;
  settled: boolean;
}
export type GuardStep =
  | { do: "wait"; why: string }
  | { do: "repay"; usdc: number; close: boolean; why: string }
  | { do: "sell"; usdc: number; why: string }
  | { do: "end"; why: string };

const DUST = 0.000_01;
/** The market takes no trade in an option's last minute. */
const LAST_CALL = 60;

/** The one next thing to do. Each step is confirmed on-chain before the next is worked out. */
export function guardStep(v: GuardView): GuardStep {
  if (!v.loan || v.owed <= DUST) return { do: "end", why: "nothing is owed any more" };
  const h = health(v.loan, v.price);
  // money the put already brought in goes to the loan first, whatever the price does
  const ready = Math.min(v.available, v.balance, v.owed);
  const paidOut = v.now < v.expiry || v.held <= 0; // after expiry, wait for the payout to reach the account
  if (ready > DUST && paidOut) {
    // Blend takes a repayment during a liquidation only if it makes the loan healthy again, which closes it
    const after = v.owed - ready <= DUST ? Infinity : health(v.loan, v.price, ready / v.factor);
    if (!v.liquidating || after > 1.0001) return { do: "repay", usdc: ready, close: v.liquidating, why: `the put brought in ${v.available.toFixed(4)} USDC` };
  }
  if (v.now >= v.expiry) {
    if (!v.settled) return { do: "wait", why: "the option expired, its settlement isn't in yet" };
    if (v.held > 0) return { do: "wait", why: "the payout is on its way to the account" };
    return { do: "end", why: v.available > DUST ? "the USDC the put paid is no longer on the account" : "the option expired and everything it earned was repaid" };
  }
  if (h > GUARD.trigger && !v.liquidating) return { do: "wait", why: `the loan is healthy (${h.toFixed(3)})` };
  if (v.now >= v.expiry - LAST_CALL) return { do: "wait", why: "too close to the expiry to sell: its payout comes next" };
  if (v.sellable < GUARD.minSize) return { do: "wait", why: v.sellable > 0.001 ? "what is left of the put is too small to trade: it pays at expiry" : "nothing left of the put to sell" };
  return {
    do: "sell", usdc: usdcToReach(v.loan, v.price, GUARD.target, v.factor) - Math.max(0, ready),
    why: v.liquidating ? "a liquidation is open" : `the loan's health is ${h.toFixed(3)}`,
  };
}

/** How much of the put to sell for `usdc`, at `unit` USDC per XLM: 1 % more than needed, and nothing too small to trade left behind. */
export function sizeToSell(usdc: number, unit: number, sellable: number): number {
  const n = Math.min(sellable, Math.max(GUARD.minSize, Math.ceil((usdc / unit) * 1.01 * 1e4) / 1e4));
  return sellable - n < GUARD.minSize ? sellable : n;
}
/** The least the contract accepts for a sale, USDC. */
export const leastPremium = (strike: number, price: number, size: number) => (Math.max(0, strike - price) * size * GUARD.minIntrinsicBps) / 10_000;
