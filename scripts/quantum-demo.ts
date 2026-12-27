// The quantum-safe key, proven on testnet: an account that asks for a passkey AND an ML-DSA-65 key refuses the passkey alone.
//
//   node scripts/quantum-demo.ts <cli identity that pays>     writes deployments/testnet-quantum.json
//
// The passkey is a software one (scripts/lib/passkey.ts), checked on-chain like a browser's. The stolen-passkey case is played
// with the passkey's real key: to the account, a signature forged by a quantum computer would look exactly the same.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, ROOT, signer, txUrl } from "../shared/src/chain.ts";
import { type Invocation, prepareAuth, SimulationError, sorobanDataFor, submitDirect, toEntry } from "../shared/src/smartaccount.ts";
import { Passkey, SecondKey } from "./lib/passkey.ts";

const identity = process.argv[2];
if (!identity) throw new Error("usage: node scripts/quantum-demo.ts <cli identity that pays>");
const payer = signer(identity);
const d: any = loadDeployment();
const passkey = new Passkey();
const second = new SecondKey(d.mldsa_verifier);
const account = passkey.deploy(identity);
console.log("account", account);

const addr = (a: string) => new Address(a).toScVal();
const transfer = (from: string, to: string, xlm: number): Invocation => ({ contract: d.xlm, fn: "transfer", args: [addr(from), addr(to), nativeToScVal(BigInt(xlm * 1e7), { type: "i128" })] });
const own = (fn: string, args: xdr.ScVal[]): Invocation => ({ contract: account, fn, args });

/** The account's entries, signed by the passkey, and by `key` too when given. */
async function signed(inv: Invocation, key?: SecondKey) {
  const { auth, latest } = await prepareAuth(inv, payer.publicKey());
  return (await passkey.sign(auth.map((a) => toEntry(a).toXDR("base64")), account, latest + 60, key)).map(toEntry);
}
async function send(inv: Invocation, key?: SecondKey): Promise<string> {
  const r = await submitDirect(inv, await signed(inv, key), payer);
  if (r.status !== "SUCCESS") throw new Error(`failed ${txUrl(r.hash)}`);
  return r.hash;
}
/** Simulated with real signatures: what the account answers. */
async function refused(inv: Invocation, key?: SecondKey): Promise<string> {
  try {
    await sorobanDataFor(inv, await signed(inv, key), payer.publicKey());
  } catch (e) {
    if (!(e instanceof SimulationError)) throw e;
    return e.errors.map((x) => `${x.contract === account ? "account" : x.contract === d.mldsa_verifier ? "verifier" : x.contract.slice(0, 6)} #${x.code}`).join(", ") || e.message.slice(0, 120);
  }
  throw new Error("NOT REFUSED");
}

const txs: Record<string, string> = {};
const step = (name: string, hash: string) => console.log((txs[name] = hash) && name, txUrl(hash));

const fund = transfer(payer.publicKey(), account, 5);
step("fund", (await submitDirect(fund, (await prepareAuth(fund, payer.publicKey())).auth.map(toEntry), payer)).hash);
step("passkey_alone_before", await send(transfer(account, payer.publicKey(), 1)));
step("add_quantum_key", await send(own("add_signer", [xdr.ScVal.scvU32(0), second.signer])));
const theft = transfer(account, payer.publicKey(), 1);
step("both_keys", await send(theft, second));

const tries = {
  "the passkey alone": await refused(theft),
  "the passkey and somebody else's quantum-safe key": await refused(theft, new SecondKey(d.mldsa_verifier)),
  "the passkey alone, to remove the quantum-safe key": await refused(own("remove_signer", [xdr.ScVal.scvU32(0), xdr.ScVal.scvU32(1)])),
};
console.log(tries);

// one refusal sent for good, without the simulation that would have stopped it, so that Stellar records it.
// Its footprint is the one of the same transfer with both keys.
const footprint = await sorobanDataFor(theft, await signed(theft, second), payer.publicKey());
const r = await submitDirect(theft, await signed(theft), payer, { skipSimulation: footprint });
if (r.status !== "FAILED") throw new Error(`expected a refusal, got ${r.status}`);
step("passkey_alone_after", r.hash);

writeFileSync(join(ROOT, "deployments", "testnet-quantum.json"), JSON.stringify({ at: new Date().toISOString(), account, verifier: d.mldsa_verifier, txs, refused: tries }, null, 2) + "\n");
