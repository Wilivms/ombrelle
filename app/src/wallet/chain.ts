/** Direct reads of testnet through the public RPC. */
import { Account, Address, nativeToScVal, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { CONTRACTS, PASSPHRASE, RPC_URL } from "../config.ts";
import type { Balances, Prepared } from "./types.ts";

const server = new rpc.Server(RPC_URL);
/** Simulations need a source account in the envelope; it is never charged and may not even exist. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const invocation = (contract: string, fn: string, args: xdr.ScVal[]) =>
  xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
  );

async function simulate(func: xdr.HostFunction) {
  const tx = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return sim;
}
/** Read-only call. */
export const read = async (contract: string, fn: string, args: xdr.ScVal[]) =>
  scValToNative((await simulate(invocation(contract, fn, args))).result!.retval);

/** What has to be signed for this call. (The kit's own builder can't carry testnet's current fees: they overflow a uint32.) */
export async function authFor(func: xdr.HostFunction): Promise<Prepared> {
  const sim = await simulate(func);
  return { func: func.toXDR("base64"), auth: sim.result!.auth.map((a) => a.toXDR("base64")), latest_ledger: sim.latestLedger };
}
export const latestLedger = async () => (await server.getLatestLedger()).sequence;

export async function balances(address: string): Promise<Balances> {
  const one = (token: string) =>
    read(token, "balance", [new Address(address).toScVal()]).then(
      (v) => Number(v) / 1e7,
      () => 0, // no account or no trustline yet
    );
  const [XLM, USDC] = await Promise.all([one(CONTRACTS.xlm), one(CONTRACTS.usdc)]);
  return { XLM, USDC };
}

export const address = (a: string) => new Address(a).toScVal();
export const i128 = (units: number) => nativeToScVal(BigInt(Math.ceil(units * 1e7)), { type: "i128" });
export const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
export const u64 = (n: number) => nativeToScVal(BigInt(n), { type: "u64" });

/** Wait until a relayed transaction is on the ledger. */
export async function confirmed(hash: string): Promise<string> {
  const res = await server.pollTransaction(hash, { attempts: 40, sleepStrategy: () => 1000 });
  if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS)
    throw new Error(`The transaction failed on Stellar (${hash.slice(0, 8)}…).`);
  return hash;
}
