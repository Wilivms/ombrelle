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
import { poolLoan, type Call, type PoolLoan } from "../../shared/src/blendpool.ts";
import { invocation } from "./wallet/chain.ts";

/** Free public servers: one refuses calls when it is busy, so the next try goes to the other. */
const SERVERS = ["https://rpc.lightsail.network", "https://mainnet.sorobanrpc.com"].map((url) => new rpc.Server(url));
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
/** Blend's Fixed v2.1 and Fixed v2: the pools made by Blend's factories where XLM was used as collateral in the week before 26 December 2026 (scripts/blend-xlm.ts), largest first. */
export const POOLS = [
  "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO",
  "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD",
];

const address = (a: string) => new Address(a).toScVal();
export const scArgs = (arg: Parameters<Call>[2]): xdr.ScVal[] =>
  !arg
    ? []
    : "address" in arg
      ? [address(arg.address)]
      : [xdr.ScVal.scvVec([nativeToScVal("Stellar", { type: "symbol" }), address(arg.asset)])];
const read: Call = async (contract, fn, arg) => {
  const nobody = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const tx = new TransactionBuilder(nobody, { fee: "100", networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeHostFunction({ func: invocation(contract, fn, scArgs(arg)), auth: [] }))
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
};

/** The account's largest loan with XLM behind it, or null. */
export async function blendLoan(account: string): Promise<PoolLoan | null> {
  const loans = await Promise.all(POOLS.map((pool) => poolLoan(read, pool, account, XLM)));
  return loans.filter((l) => l !== null).sort((a, b) => b.debt - a.debt)[0] ?? null;
}
