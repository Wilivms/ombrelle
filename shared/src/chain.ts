// Chain access shared by the keeper, indexer and agent.
//
// Contract clients are generated at runtime from the on-chain spec
// (`contract.Client.from`), so they always match the deployed WASM. Contract
// errors are surfaced as `ContractError` with the numeric code and its name.
import { contract, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const NETWORK = process.env.STELLAR_NETWORK ?? "testnet";
// "local" = `stellar container start local` (quickstart, standalone), used by the redeploy drill
export const RPC_URL = process.env.STELLAR_RPC_URL ?? (NETWORK === "local" ? "http://localhost:8000/rpc" : "https://soroban-testnet.stellar.org");
export const PASSPHRASE = NETWORK === "mainnet" ? Networks.PUBLIC : NETWORK === "local" ? Networks.STANDALONE : Networks.TESTNET;
export const EXPLORER = `https://stellar.expert/explorer/${NETWORK}`;
export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;

/** Load the repo-root .env into process.env (existing variables win). Values are never logged. */
export function loadEnv(path = join(ROOT, ".env")): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

export interface Deployment {
  network: string;
  oracle_guard: string;
  market: string;
  admin: string;
  maker: string;
  usdc: string;
  xlm: string;
  [k: string]: string;
}

export function loadDeployment(): Deployment {
  return JSON.parse(readFileSync(join(ROOT, "deployments", `${NETWORK}.json`), "utf8"));
}

/**
 * Signing key for a role: the env var (hosted deployments) or the local
 * stellar CLI keystore identity (this Mac). Never printed.
 */
export function signer(identity: string, envVar?: string): Keypair {
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (fromEnv) return Keypair.fromSecret(fromEnv);
  const r = spawnSync("stellar", ["keys", "secret", identity], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`no key for ${identity} (set ${envVar ?? "an env var"} or create the CLI identity)`);
  return Keypair.fromSecret(r.stdout.trim());
}

export const MARKET_ERRORS: Record<number, string> = {
  1: "Paused", 2: "UnknownUnderlying", 3: "OffGrid", 4: "ExpiryOutOfRange", 5: "StrikeOutOfBand",
  6: "UnknownSeries", 7: "InvalidInstrument", 8: "QuoteExpired", 9: "QuoteTtlTooLong", 10: "WrongTaker",
  11: "UnknownMaker", 12: "NonceUsed", 13: "SizeOutOfRange", 14: "CapExceeded", 15: "InsufficientMakerBalance",
  16: "SeriesClosed", 17: "NotExpired", 18: "AlreadyClaimed", 19: "UnknownPosition", 20: "InvalidAmount",
  21: "UnsupportedToken", 22: "SelfTrade", 23: "Overflow", 24: "InvalidConfig", 25: "InvalidPayoutAddress",
  26: "NotTokenized", 27: "PositionTokenized", 28: "TokensDisabled", 29: "MakerBanned", 30: "AlreadyMaker",
  31: "InvalidUrl", 32: "MakerBondTooLow", 33: "OpenMakerCapExceeded",
};
export const GUARD_ERRORS: Record<number, string> = {
  1: "AssetNotConfigured", 2: "OutsideFixingWindow", 3: "AlreadyFinalized", 4: "NotExpired", 5: "FixingUnavailable",
  6: "PythNotConfigured", 7: "PythInvalid", 8: "PythOutOfWindow", 9: "StaleSpot", 10: "SpotUnavailable",
  11: "InvalidConfig", 12: "TooEarly",
};

export class ContractError extends Error {
  code: number;
  name: string;
  constructor(code: number, names: Record<number, string>, detail: string) {
    super(`${names[code] ?? "ContractError"} (#${code}) ${detail}`.trim());
    this.code = code;
    this.name = names[code] ?? `Contract#${code}`;
  }
}

/** Errors worth retrying (network, RPC, tx timing), as opposed to contract errors. */
export const isTransient = (e: unknown) => !(e instanceof ContractError);

export interface TxResult<T = unknown> {
  result: T;
  hash?: string;
}

/** A contract with read (simulate) and write (sign + send) helpers. */
export class Contract {
  readonly id: string;
  private names: Record<number, string>;
  private client: any;
  private kp?: Keypair;

  private constructor(id: string, client: any, names: Record<number, string>, kp?: Keypair) {
    this.id = id;
    this.client = client;
    this.names = names;
    this.kp = kp;
  }

  /** `source` pays fees and signs; for read-only use any funded account address. */
  static async connect(id: string, names: Record<number, string>, source: Keypair | string): Promise<Contract> {
    const kp = typeof source === "string" ? undefined : source;
    const client = await contract.Client.from({
      contractId: id,
      networkPassphrase: PASSPHRASE,
      rpcUrl: RPC_URL,
      allowHttp: RPC_URL.startsWith("http://"), // the local drill's quickstart RPC; testnet is https
      publicKey: typeof source === "string" ? source : source.publicKey(),
      ...(kp ? contract.basicNodeSigner(kp, PASSPHRASE) : {}),
    });
    return new Contract(id, client, names, kp);
  }

  private async assemble(method: string, args: Record<string, unknown>) {
    const fn = this.client[method];
    if (typeof fn !== "function") throw new Error(`${this.id} has no method ${method}`);
    const tx = await fn.call(this.client, args);
    const simErr = (tx.simulation as any)?.error as string | undefined;
    if (simErr) {
      const m = simErr.match(/Error\(Contract, #(\d+)\)/);
      if (m) throw new ContractError(Number(m[1]), this.names, `in ${method}`);
      throw new Error(`${method} simulation failed: ${simErr.slice(0, 400)}`);
    }
    return tx;
  }

  /** Simulate only and return the decoded value (Result is unwrapped). */
  async read<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const tx = await this.assemble(method, args);
    return unwrap(tx.result) as T;
  }

  /** Simulate, sign, send and wait. Throws ContractError on contract failure. */
  async send<T = any>(method: string, args: Record<string, unknown> = {}): Promise<TxResult<T>> {
    if (!this.kp) throw new Error("read-only contract handle");
    const tx = await this.assemble(method, args);
    // Nothing to write (e.g. TTL already extended, series already listed):
    // the call is a no-op, so report its result without sending a tx.
    if (tx.isReadCall) return { result: unwrap(tx.result) as T, hash: undefined };
    const sent = await tx.signAndSend();
    const hash: string | undefined = sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash;
    return { result: unwrap(sent.result) as T, hash };
  }
}

function unwrap(v: any): unknown {
  if (v && typeof v === "object" && typeof v.isOk === "function") {
    if (v.isOk()) return v.unwrap();
    throw new Error(`contract returned Err ${JSON.stringify(v.unwrapErr())}`);
  }
  return v;
}

/** Every RPC call has a deadline (the SDK's default is none): a hung RPC must not stall a keeper or agent cycle. */
export const RPC_TIMEOUT_MS = 30_000;
export const rpcServer = () => new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith("http://"), timeout: RPC_TIMEOUT_MS });

/** True if the contract instance exists on chain (false after a testnet reset). */
export async function contractExists(id: string): Promise<boolean> {
  try {
    await rpcServer().getContractData(id, contractInstanceKey(), rpc.Durability.Persistent);
    return true;
  } catch (e: any) {
    if (String(e?.message ?? e).match(/not found|404/i)) return false;
    throw e;
  }
}

import { xdr } from "@stellar/stellar-sdk";
const contractInstanceKey = () => xdr.ScVal.scvLedgerKeyContractInstance();

export async function retry<T>(label: string, fn: () => Promise<T>, attempts = 4, baseMs = 2000): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isTransient(e) || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i));
    }
  }
  throw last instanceof Error ? last : new Error(`${label}: ${String(last)}`);
}

/** Structured JSON log line. */
export function log(level: "debug" | "info" | "warn" | "error" | "alert", msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (level === "error" || level === "alert" ? process.stderr : process.stdout).write(line + "\n");
}
