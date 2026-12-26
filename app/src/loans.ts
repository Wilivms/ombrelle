/** Loans on our Blend pool (testnet): reading one, opening it, closing it, and the guard's state. */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { poolLoan, type Call, type PoolLoan } from "../../shared/src/blendpool.ts";
import accounts from "../../deployments/testnet-agent.json";
import { get, post } from "./api.ts";
import { scArgs } from "./blend.ts";
import { CONTRACTS } from "./config.ts";
import { GUARD, guardPut, liquidationPrice, type Loan } from "./loan.ts";
import { bestPrice, expiries, strikesFor, type Position, type Series } from "./options.ts";
import { address, i128, invocation, read, u32 } from "./wallet/chain.ts";

/** The hosted agent's public key: the signer the owner puts in the rule. */
export const AGENT = accounts.agent_signer;
/** This pool's factors, the same as Blend's Fixed v2.1 on mainnet. */
export const POOL = { xlm: 0.75, usdc: 0.95 };

const call: Call = (contract, fn, arg) => read(contract, fn, scArgs(arg));
export const myLoan = (account: string) => poolLoan(call, CONTRACTS.loanPool, account, CONTRACTS.xlm);
export const poolPrice = async () =>
  Number((await call(CONTRACTS.loanOracle, "lastprice", { asset: CONTRACTS.xlm })).price) / 1e14;

export interface GuardEvent {
  at: number;
  kind: "started" | "sold" | "repaid" | "refused" | "error" | "ended" | "cancelled";
  text: string;
  tx?: string;
}
export interface Guard {
  id: string;
  account: string;
  rule: number;
  status: "active" | "ended" | "cancelled";
  series: number;
  strike: number;
  expiry: number;
  health: number | null;
  held: number;
  earned: number;
  repaid: number;
  saying: string;
  events: GuardEvent[];
}
export const guardsOf = async (account: string) =>
  (await get<{ guards: Guard[] }>(`/api/agent/guards?account=${account}`)).guards;
export const startGuard = (account: string, rule: number) => post<Guard>("/api/agent/guards", { account, rule });

const REQUEST = { supplyCollateral: 2, withdrawCollateral: 3, borrow: 4, repay: 5 };
/** Blend's `submit`: the loan, the money and the refund are all this account's. */
function submit(account: string, requests: [keyof typeof REQUEST, string, number][]): xdr.HostFunction {
  const list = requests.map(([type, asset, amount]) =>
    xdr.ScVal.scvMap(
      [
        ["address", address(asset)] as const,
        ["amount", i128(amount)] as const,
        ["request_type", u32(REQUEST[type])] as const,
      ].map(([k, val]) => new xdr.ScMapEntry({ key: nativeToScVal(k, { type: "symbol" }), val })),
    ),
  );
  const me = address(account);
  return invocation(CONTRACTS.loanPool, "submit", [me, me, me, xdr.ScVal.scvVec(list)]);
}
export const openLoan = (account: string, xlm: number, usdc: number) =>
  submit(account, [
    ["supplyCollateral", CONTRACTS.xlm, xlm],
    ["borrow", CONTRACTS.usdc, usdc],
  ]);
/** Pay everything back and take the XLM out. Blend refunds what is over; `has` is the account's USDC. */
export const closeLoan = (account: string, l: PoolLoan, has: number) =>
  submit(account, [
    ["repay", CONTRACTS.usdc, Math.min(has, l.debts[0].amount * 1.01)],
    ["withdrawCollateral", CONTRACTS.xlm, l.xlm * 1.01],
  ]);

export interface Cover {
  put: Series;
  size: number;
  /** at the makers' indicative prices, USDC */
  cost: number;
}
/** For about one, two and four weeks: the cheapest put that lets the guard work. */
export function covers(series: Series[], l: Loan, now: number): Cover[] {
  const dates = expiries(series, "XLM", now).filter((x) => x - now > 86_400);
  const best = dates.flatMap((x) => {
    const chain = strikesFor(series, "XLM", "protect", x);
    const c = guardPut(chain, l, (p) => bestPrice(chain, p, "protect")?.price ?? null);
    return c ? [c] : [];
  });
  const near = (days: number) =>
    [...best].sort((a, b) => Math.abs(a.put.expiry - now - days * 86_400) - Math.abs(b.put.expiry - now - days * 86_400))[0];
  return [7, 14, 30].map(near).filter((c, i, all) => c && all.indexOf(c) === i);
}
/** A put already on the account that is good enough for the guard: bought a moment ago, before the rule was signed. */
export function heldCover(
  positions: Position[],
  l: Loan,
  now: number,
): { series: number; strike: number; expiry: number; size: number } | null {
  const at = liquidationPrice(l);
  if (at === null) return null;
  const good = positions.filter(
    (p) =>
      p.open &&
      p.tradable &&
      p.strategy === "protect" &&
      p.asset === "XLM" &&
      p.expiry - now > 3600 &&
      p.strikes[0] >= at * (1 + GUARD.strikeOver / 2),
  );
  const p = good.sort((a, b) => b.size - a.size)[0];
  return p ? { series: p.legs[0], strike: p.strikes[0], expiry: p.expiry, size: p.size } : null;
}
