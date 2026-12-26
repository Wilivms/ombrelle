// OpenZeppelin smart accounts (stellar-accounts v0.8.0 account WASM, the one
// the Smart Account Kit deploys) driven from Node with ed25519 External
// signers: build rule/policy arguments, sign auth entries with the
// `AuthDigestPreimage` digest ("preimage-v1"), submit directly or gasless
// through OpenZeppelin Channels.
import { authorizeEntry, type FeeBumpTransaction, hash, Keypair, nativeToScVal, rpc, TransactionBuilder, xdr, Operation, Address, Account, Transaction } from "@stellar/stellar-sdk";
import { ChannelsClient } from "@openzeppelin/relayer-plugin-channels";
import { NETWORK, PASSPHRASE, rpcServer } from "./chain.ts";

/** Testnet verifier and account WASM used by the Smart Account Kit (v0.8.0 set). */
export const SAK = {
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
};

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const addr = (a: string) => new Address(a).toScVal();
const vec = (xs: xdr.ScVal[]) => xdr.ScVal.scvVec(xs);
/** contracttype struct: map with symbol keys sorted */
export const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );

export function ed25519Signer(publicKey: string, verifier = SAK.ed25519Verifier): xdr.ScVal {
  return vec([sym("External"), addr(verifier), xdr.ScVal.scvBytes(Keypair.fromPublicKey(publicKey).rawPublicKey())]);
}
export const callContract = (contract: string) => vec([sym("CallContract"), addr(contract)]);

export interface AgentLimits {
  allowedTrades: number;
  assets: { underlying: number; maxSizePerFill: bigint; maxSizePerPeriod: bigint }[];
  maxPremiumPerFill: bigint;
  maxPremiumPerPeriod: bigint;
  periodLedgers: number;
  maxExpiry: number;
}
export const TRADES = { BUY_PUT: 1, SELL_PUT: 2, BUY_COVERED_CALL: 4, SELL_COVERED_CALL: 8, BUY_CALL_SPREAD: 16, SELL_CALL_SPREAD: 32, BUY_PUT_SPREAD: 64, SELL_PUT_SPREAD: 128 };

export const agentLimitsScVal = (l: AgentLimits) =>
  struct({
    allowed_trades: u32(l.allowedTrades),
    assets: vec(l.assets.map((a) => struct({ underlying: u32(a.underlying), max_size_per_fill: i128(a.maxSizePerFill), max_size_per_period: i128(a.maxSizePerPeriod) }))),
    max_premium_per_fill: i128(l.maxPremiumPerFill),
    max_premium_per_period: i128(l.maxPremiumPerPeriod),
    period_ledgers: u32(l.periodLedgers),
    max_expiry: u64(l.maxExpiry),
  });

export interface TransferLimits {
  to: string;
  maxPerTransfer: bigint;
  maxPerPeriod: bigint;
  periodLedgers: number;
}
export const transferLimitsScVal = (l: TransferLimits) =>
  struct({ to: addr(l.to), max_per_transfer: i128(l.maxPerTransfer), max_per_period: i128(l.maxPerPeriod), period_ledgers: u32(l.periodLedgers) });

/** Arguments of `add_context_rule(context_type, name, valid_until, signers, policies)`. */
export function addContextRuleArgs(o: { target: string; name: string; validUntil: number | null; signers: xdr.ScVal[]; policies: [string, xdr.ScVal][] }) {
  return [
    callContract(o.target),
    xdr.ScVal.scvString(o.name),
    o.validUntil === null ? xdr.ScVal.scvVoid() : u32(o.validUntil),
    vec(o.signers),
    xdr.ScVal.scvMap(o.policies.map(([p, v]) => new xdr.ScMapEntry({ key: addr(p), val: v })).sort((a: any, b: any) => cmpAddr(a.key, b.key))),
  ];
}
function cmpAddr(a: xdr.ScVal, b: xdr.ScVal) {
  return Buffer.compare(a.toXDR(), b.toXDR());
}

/** sha256(XDR(AuthDigestPreimage { account, signature_payload, context_rule_ids })) */
export function authDigest(account: string, signaturePayload: Buffer, contextRuleIds: number[]): Buffer {
  const pre = struct({ account: addr(account), signature_payload: xdr.ScVal.scvBytes(signaturePayload), context_rule_ids: vec(contextRuleIds.map(u32)) });
  return Buffer.from(hash(pre.toXDR()));
}

/** The address an auth entry authorizes for, or null for source-account credentials. */
export function entryAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c: any = (entry as any).credentials;
  if (c.type === "sorobanCredentialsSourceAccount") return null;
  const a = c.type === "sorobanCredentialsAddress" ? c.address : c.type === "sorobanCredentialsAddressV2" ? c.addressV2 : c.addressWithDelegates?.addressCredentials;
  return a ? Address.fromScAddress(a.address).toString() : null;
}

/**
 * Sign every auth entry whose credentials are `account` with the given ed25519
 * External signers, for the given rule ids (one per auth context, in order).
 * The host's signature payload (legacy or address-bound V2 preimage, built by
 * the SDK) is wrapped in the account's AuthDigestPreimage and signed.
 */
export async function signSmartAccountEntries(
  entries: xdr.SorobanAuthorizationEntry[],
  account: string,
  signers: Keypair[],
  contextRuleIds: number[],
  validUntilLedger: number,
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const out: xdr.SorobanAuthorizationEntry[] = [];
  for (const raw of entries) {
    const entry = toEntry(raw);
    if (entryAddress(entry) !== account) {
      out.push(entry);
      continue;
    }
    const signed = await authorizeEntry(
      entry,
      async (_preimage: unknown, payload: Uint8Array) => {
        const digest = authDigest(account, Buffer.from(payload), contextRuleIds);
        const sigMap = signers
          .map((kp) => new xdr.ScMapEntry({ key: ed25519Signer(kp.publicKey()), val: xdr.ScVal.scvBytes(kp.sign(digest)) }))
          .sort((x: any, y: any) => cmpAddr(x.key, y.key));
        return { signatureScVal: struct({ signers: xdr.ScVal.scvMap(sigMap), context_rule_ids: vec(contextRuleIds.map(u32)) }), address: account };
      },
      validUntilLedger,
      PASSPHRASE,
      account,
    );
    out.push(signed);
  }
  return out;
}

/** Normalise an auth entry: RPC results may come as base64 or as XDR objects from another stellar-base copy. */
export function toEntry(raw: any): xdr.SorobanAuthorizationEntry {
  if (typeof raw === "string") return xdr.SorobanAuthorizationEntry.fromXDR(raw, "base64");
  if (raw instanceof xdr.SorobanAuthorizationEntry) return raw;
  throw new Error(`unexpected auth entry ${typeof raw} ${Object.keys(raw ?? {}).join(",")}`);
}

/** Contexts of an auth entry in the order the account's __check_auth sees them (depth-first). */
export function authContexts(entry: xdr.SorobanAuthorizationEntry): string[] {
  const out: string[] = [];
  const walk = (inv: any) => {
    const f = inv.function;
    if (f.type === "sorobanAuthorizedFunctionTypeContractFn") {
      const c = f.contractFn;
      out.push(`${Address.fromScAddress(c.contractAddress).toString()}.${c.functionName.toString()}`);
    } else out.push("create_contract");
    for (const sub of inv.subInvocations) walk(sub);
  };
  walk((entry as any).rootInvocation);
  return out;
}

export interface Invocation {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}
export const hostFn = (i: Invocation) =>
  xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(i.contract).toScAddress(), functionName: i.fn, args: i.args }),
  );

/** An invocation, or a ready host function (deploying a smart account). */
const asHostFn = (x: Invocation | xdr.HostFunction) => ("contract" in x ? hostFn(x as Invocation) : (x as xdr.HostFunction));

/**
 * Simulate `inv` with `source` as the (fee) source and return the auth entries
 * to sign. `ruleIds(contexts)` maps the contexts to context rule ids.
 */
export async function prepareAuth(inv: Invocation, source: string) {
  const server = rpcServer();
  const acct = await server.getAccount(source);
  const tx = new TransactionBuilder(acct, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: hostFn(inv), auth: [] }))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimulationError(sim.error, (sim as any).events);
  const latest = (await server.getLatestLedger()).sequence;
  return { auth: sim.result!.auth, latest };
}

export class SimulationError extends Error {
  raw: string;
  /** contract errors from diagnostic events, in order: { contract, code } */
  errors: { contract: string; code: number }[];
  constructor(raw: string, events: any[] = []) {
    const errors = contractErrors(events);
    super(`simulation failed: ${raw.slice(0, 120)}${errors.length ? ` [${errors.map((x) => `${x.contract.slice(0, 6)}#${x.code}`).join(", ")}]` : ""}`);
    this.raw = raw;
    this.errors = errors;
    this.eventCount = events?.length ?? 0;
    this.events = events ?? [];
  }
  eventCount: number;
  events: any[];
  /** contract error codes in the diagnostic trace, innermost last */
  get codes(): number[] {
    return [...this.raw.matchAll(/Error\(Contract, #(\d+)\)/g)].map((x) => Number(x[1]));
  }
}

/** Extract `Error(Contract, #n)` raised by contracts from simulation diagnostic events. */
export function contractErrors(events: any[]): { contract: string; code: number }[] {
  const out: { contract: string; code: number }[] = [];
  for (const de of events ?? []) {
    try {
      const ev: any = typeof de === "string" ? xdr.DiagnosticEvent.fromXDR(de, "base64") : de;
      const e = ev.event;
      const body = e.body?.v0 ?? e.body;
      const topics: any[] = body?.topics ?? [];
      const isError = topics.some((t: any) => t?.type === "scvSymbol" && String(t.sym ?? t.value) === "error");
      if (!isError) continue;
      for (const t of topics) {
        const err = t?.type === "scvError" ? t.error : null;
        const code = err?.contract ?? (err?.type === "sceContract" ? err.contractCode : undefined);
        if (code !== undefined) {
          const contract = e.contractId ? Address.contract(Buffer.from(e.contractId.value ?? e.contractId)).toString() : "host";
          if (!out.some((x) => x.contract === contract && x.code === Number(code))) out.push({ contract, code: Number(code) });
        }
      }
    } catch {
      /* ignore undecodable events */
    }
  }
  return out;
}

/** Rent moves between simulation and inclusion; what isn't used is refunded. */
const FEE_MARGIN_PCT = 115n;
const UINT32_MAX = 4_294_967_295n;

/**
 * A contract call whose own fee is 0, to be paid by a fee-bump. The real resource fee sits in the Soroban data, an
 * int64: at the 2026-12 testnet rent a fill can cost more than the 429.5 XLM a plain transaction can carry (uint32).
 */
export function zeroFeeTx(source: Account, op: xdr.Operation, sim: rpc.Api.SimulateTransactionSuccessResponse, timeoutS = 120): Transaction {
  const data: any = sim.transactionData.build();
  const resourceFee = (BigInt(data.resourceFee) * FEE_MARGIN_PCT) / 100n;
  data.resourceFee = 0n; // the builder would add it to the uint32 fee
  const env = new TransactionBuilder(source, { fee: "0", networkPassphrase: PASSPHRASE }).setSorobanData(data).addOperation(op).setTimeout(timeoutS).build().toEnvelope();
  const body: any = (env as any).v1.tx;
  body.ext.sorobanData.resourceFee = resourceFee;
  body.fee = 0;
  return new Transaction(env, PASSPHRASE);
}
/** The resource fee a Soroban transaction declares, in stroops (0 for a classic one). */
export function declaredResourceFee(tx: Transaction): bigint {
  const ext: any = (tx.toEnvelope() as any).v1?.tx?.ext;
  return BigInt(ext?.sorobanData?.resourceFee ?? 0);
}
export function feeBump(inner: Transaction, payer: Keypair): FeeBumpTransaction {
  const bump = TransactionBuilder.buildFeeBumpTransaction(payer, "1000", inner, PASSPHRASE);
  bump.sign(payer);
  return bump;
}

/** Submit with a funded classic account paying fees (re-simulated with the signed auth). */
export async function submitDirect(inv: Invocation | xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[], feePayer: Keypair, opts: { skipSimulation?: xdr.SorobanTransactionData } = {}) {
  const server = rpcServer();
  const acct = await server.getAccount(feePayer.publicKey());
  const builder = () =>
    new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), { fee: "1000000", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.invokeHostFunction({ func: asHostFn(inv), auth }))
      .setTimeout(120);
  let built;
  if (opts.skipSimulation) {
    // submit without preflight (used to record an on-chain failure)
    built = builder().setSorobanData(opts.skipSimulation).build();
  } else {
    const raw = builder().build();
    const sim = await server.simulateTransaction(raw);
    if (rpc.Api.isSimulationError(sim)) throw new SimulationError(sim.error, (sim as any).events);
    const fee = (BigInt((sim.transactionData.build() as any).resourceFee) * FEE_MARGIN_PCT) / 100n;
    if (fee > UINT32_MAX) {
      const inner = zeroFeeTx(new Account(acct.accountId(), acct.sequenceNumber()), Operation.invokeHostFunction({ func: asHostFn(inv), auth }), sim);
      inner.sign(feePayer);
      built = feeBump(inner, feePayer);
    } else built = rpc.assembleTransaction(raw, sim).build();
  }
  if (built instanceof Transaction && !built.signatures.length) built.sign(feePayer);
  const sent = await server.sendTransaction(built);
  if (sent.status === "ERROR") throw new Error(`send failed: ${sent.errorResult ? Buffer.from((sent.errorResult as any).toXDR()).toString("base64") : "unknown"}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  return { hash: sent.hash, status: res.status, result: res };
}

/** Simulation footprint/resources for an invocation with signed auth (to reuse for a no-preflight submit). */
export async function sorobanDataFor(inv: Invocation, auth: xdr.SorobanAuthorizationEntry[], feePayer: string) {
  const server = rpcServer();
  const acct = await server.getAccount(feePayer);
  const tx = new TransactionBuilder(acct, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: hostFn(inv), auth }))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimulationError(sim.error, (sim as any).events);
  return sim.transactionData.build();
}

/** Gasless submit through OpenZeppelin Channels (fees paid by the relayer). */
export async function submitChannels(inv: Invocation | xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[], apiKey = process.env.CHANNELS_API_KEY) {
  if (!apiKey) throw new Error("CHANNELS_API_KEY not set");
  const client = new ChannelsClient({ baseUrl: `https://channels.openzeppelin.com/${NETWORK}`, apiKey });
  const r = await client.submitSorobanTransaction({ func: asHostFn(inv).toXDR("base64"), auth: auth.map((a) => a.toXDR("base64")) });
  return { hash: r.hash, status: r.status, id: r.transactionId };
}

export { Account };

// ------------------------------------------------------------ the loan guard (contracts/ombrelle_policy/loan_guard)
export interface GuardParams {
  market: string;
  oracle: string;
  pool: string;
  usdc: string;
  series: number;
  /** 7 decimals */
  strike: bigint;
  expiry: number;
  maxSize: bigint;
  triggerPrice: bigint;
  minIntrinsicBps: number;
}
export const guardParamsScVal = (p: GuardParams) =>
  struct({
    market: addr(p.market), oracle: addr(p.oracle), pool: addr(p.pool), usdc: addr(p.usdc), series: u32(p.series), underlying: u32(0), strike: i128(p.strike),
    expiry: u64(p.expiry), max_size: i128(p.maxSize), trigger_price: i128(p.triggerPrice), min_intrinsic_bps: u32(p.minIntrinsicBps),
  });
/** `add_context_rule` for the guard: one rule of type `Default`, whose policy refuses every call it doesn't list. */
export const guardRuleArgs = (policy: string, agent: string, validUntil: number, p: GuardParams) => [
  vec([sym("Default")]), xdr.ScVal.scvString("omb-loan"), u32(validUntil), vec([ed25519Signer(agent)]),
  xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: addr(policy), val: guardParamsScVal(p) })]),
];
/** Blend's `submit(from, spender, to, requests)`, all three the same account. */
export const BLEND_REQUEST = { supply: 0, supplyCollateral: 2, withdrawCollateral: 3, borrow: 4, repay: 5, fillLiquidation: 6, closeLiquidation: 9 } as const;
export const blendSubmit = (pool: string, account: string, requests: { type: number; address: string; amount: bigint }[]): Invocation => ({
  contract: pool, fn: "submit",
  args: [addr(account), addr(account), addr(account), vec(requests.map((r) => struct({ request_type: u32(r.type), address: addr(r.address), amount: i128(r.amount) })))],
});
