/** Someone's Blend loan, read from Stellar MAINNET through a public RPC. Nothing is signed: an address is enough. */
import {
  Account,
  Address,
  Networks,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { Loan } from "./loan.ts";
import { invocation } from "./wallet/chain.ts";

/** Free public servers: one refuses calls when it is busy, so the next try goes to the other. */
const SERVERS = ["https://rpc.lightsail.network", "https://mainnet.sorobanrpc.com"].map((url) => new rpc.Server(url));
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
/** The Blend pools where XLM was used as collateral in the week before 26 December 2026 (scripts/blend-xlm.ts), largest first. */
export const POOLS = [
  "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO",
  "CACSQWCMKG45TUHCQ3LXHOB7YEEJH4W376ZHQPXH2IZ3TE4NJHFZMCY7",
  "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD",
  "CAUTPSQDAJEUV5XEU3EXFVYRGDJLEJGVTFJCFZCSPTDCREAMZ573VF4D",
];

const address = (a: string) => new Address(a).toScVal();
async function read(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<any> {
  const nobody = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const tx = new TransactionBuilder(nobody, { fee: "100", networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeHostFunction({ func: invocation(contract, fn, args), auth: [] }))
    .setTimeout(60)
    .build();
  for (let i = 0; ; i++) {
    try {
      const sim = await SERVERS[i % 2].simulateTransaction(tx);
      if (!rpc.Api.isSimulationError(sim)) return scValToNative(sim.result!.retval);
      throw new Error(sim.error);
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 300 * 2 ** i));
    }
  }
}

export interface PoolLoan extends Loan {
  pool: string;
  /** what is owed in assets other than XLM, USD */
  owed: number;
  /** XLM's price for this pool */
  price: number;
}

/** The account's largest loan with XLM behind it, or null. */
export async function blendLoan(account: string): Promise<PoolLoan | null> {
  const loans = await Promise.all(POOLS.map((pool) => inPool(pool, account)));
  return loans.filter((l) => l !== null).sort((a, b) => b.debt - a.debt)[0] ?? null;
}

async function inPool(pool: string, account: string): Promise<PoolLoan | null> {
  const p = await read(pool, "get_positions", [address(account)]);
  const owes = Object.entries<bigint>(p.liabilities);
  const posted = Object.entries<bigint>(p.collateral);
  if (!owes.length || !posted.length) return null;
  const [{ oracle }, assets] = await Promise.all([read(pool, "get_config"), read(pool, "get_reserve_list")]);
  const decimals = await read(oracle, "decimals");
  const reserve = async (i: string) => {
    const asset: string = assets[Number(i)];
    const [r, quoted] = await Promise.all([
      read(pool, "get_reserve", [address(asset)]),
      read(oracle, "lastprice", [xdr.ScVal.scvVec([nativeToScVal("Stellar", { type: "symbol" }), address(asset)])]),
    ]);
    if (!quoted) throw new Error("Blend has no price for one of this loan's assets right now.");
    return { asset, price: Number(quoted.price) / 10 ** decimals, r, unit: 10 ** (r.config.decimals + 12) };
  };
  const out: PoolLoan = { pool, price: 0, owed: 0, xlm: 0, weight: 0, debt: 0, other: 0 };
  let xlmCounted = 0;
  for (const [i, n] of posted) {
    const { asset, price, r, unit } = await reserve(i);
    const amount = (Number(n) * Number(r.data.b_rate)) / unit;
    const counted = (amount * r.config.c_factor) / 1e7;
    if (asset === XLM) ((out.xlm = amount), (out.price = price), (xlmCounted = counted));
    else out.other += counted * price;
  }
  for (const [i, n] of owes) {
    const { asset, price, r, unit } = await reserve(i);
    const amount = (Number(n) * Number(r.data.d_rate)) / unit;
    const counted = (amount * 1e7) / r.config.l_factor;
    if (asset === XLM) xlmCounted -= counted;
    else ((out.owed += amount * price), (out.debt += counted * price));
  }
  if (!out.xlm || out.debt <= 0) return null;
  out.weight = xlmCounted / out.xlm;
  return out;
}
