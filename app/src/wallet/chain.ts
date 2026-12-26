/** Direct reads of testnet through the public RPC. */
import { Account, Address, nativeToScVal, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Unconfirmed } from "../api.ts";
import { CONTRACTS, PASSPHRASE, RPC_URL } from "../config.ts";
import type { Balances, Prepared } from "./types.ts";

const server = new rpc.Server(RPC_URL);
/** Simulations need a source account in the envelope; it is never charged and may not even exist. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const invocation = (contract: string, fn: string, args: xdr.ScVal[]) =>
  xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
  );

/** The contract said no. Anything else that goes wrong is the network. */
export class SimulationError extends Error {}

async function simulate(func: xdr.HostFunction) {
  const tx = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimulationError(sim.error);
  return sim;
}
/** Read-only call. */
export const readRaw = async (contract: string, fn: string, args: xdr.ScVal[]) =>
  (await simulate(invocation(contract, fn, args))).result!.retval;
export const read = async (contract: string, fn: string, args: xdr.ScVal[]) => scValToNative(await readRaw(contract, fn, args));

/** What has to be signed for this call. (The kit's own builder can't carry testnet's current fees: they overflow a uint32.) */
export async function authFor(func: xdr.HostFunction): Promise<Prepared> {
  const sim = await simulate(func);
  return { func: func.toXDR("base64"), auth: sim.result!.auth.map((a) => a.toXDR("base64")), latest_ledger: sim.latestLedger };
}
export const latestLedger = async () => (await server.getLatestLedger()).sequence;

/** Throws when the network is down: "0 USDC" would be a lie. */
export async function balances(address: string): Promise<Balances> {
  const one = (token: string) =>
    read(token, "balance", [new Address(address).toScVal()]).then(
      (v) => Number(v) / 1e7,
      (e) => {
        if (e instanceof SimulationError) return 0; // no account or no trustline yet
        throw e;
      },
    );
  const [XLM, USDC] = await Promise.all([one(CONTRACTS.xlm), one(CONTRACTS.usdc)]);
  return { XLM, USDC };
}

/** SHA-256 of the code a contract runs. */
export async function codeHash(contract: string): Promise<string> {
  const entry = await server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance());
  const code: Uint8Array = (entry.val as any).contractData.val.instance.executable.wasmHash.value;
  return [...code].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const address = (a: string) => new Address(a).toScVal();
export const i128 = (units: number) => nativeToScVal(BigInt(Math.ceil(Number((units * 1e7).toFixed(3)))), { type: "i128" });
export const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
export const u64 = (n: number) => nativeToScVal(BigInt(n), { type: "u64" });

/** Wait until a relayed transaction is on the ledger, and read what the contract returned. */
export async function landed(hash: string): Promise<{ hash: string; value: any }> {
  const res = await server.pollTransaction(hash, { attempts: 40, sleepStrategy: () => 1000 });
  if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new Unconfirmed(hash);
  if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS)
    throw new Error(`The transaction failed on Stellar (${hash.slice(0, 8)}…).`);
  return { hash, value: res.returnValue ? scValToNative(res.returnValue) : undefined };
}
