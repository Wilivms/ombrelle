/** Passkey smart account (Smart Account Kit): no seed phrase, no fees. Every write goes through the gateway's relay. */
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { IndexedDBStorage, SmartAccountKit } from "smart-account-kit";
import { post, submit } from "../api.ts";
import { CONTRACTS, GATEWAY, PASSPHRASE, RPC_URL, SMART_ACCOUNT } from "../config.ts";
import { address as addr, authFor, i128, invocation, landed, latestLedger, u32, u64 } from "./chain.ts";
import { GUARD } from "../loan.ts";
import type { AgentDraft, AgentLimits, AgentWallet, GuardTerms, Prepared, Progress, TransferLimits } from "./types.ts";

const kit = new SmartAccountKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  accountWasmHash: SMART_ACCOUNT.wasmHash,
  webauthnVerifierAddress: SMART_ACCOUNT.webauthnVerifier,
  ed25519VerifierAddress: SMART_ACCOUNT.ed25519Verifier,
  rpName: "Ombrelle",
  relayerUrl: `${GATEWAY}/api/relay`,
  storage: new IndexedDBStorage(),
});
// The kit's own client adds X-Client-* headers, which the gateway's CORS policy doesn't allow. Same request, without them.
if (kit.relayer)
  kit.relayer.send = async (func, auth) => {
    try {
      return { success: true, hash: (await relay({ func, auth })).hash };
    } catch (e) {
      return { success: false, error: (e as Error).message };
    }
  };

/** The owner's own rule, created with the account: any call, signed by the passkey. */
const OWNER_RULE = 0;
const LEDGER_SECONDS = 5;

/** Back from a stored session, without a prompt. */
export async function restore(): Promise<AgentWallet | null> {
  const c = await kit.connectWallet();
  return c ? wallet(c.contractId) : null;
}

export async function create(progress: Progress): Promise<AgentWallet> {
  progress("Waiting for your passkey");
  const made = await kit.createWallet("Ombrelle", `Ombrelle ${new Date().toISOString().slice(0, 10)}`, {
    autoSubmit: true,
    authenticatorSelection: { residentKey: "required" },
  });
  if (made.submitResult && !made.submitResult.success) throw made.submitResult.error;
  return wallet(made.contractId);
}

export async function signIn(progress: Progress): Promise<AgentWallet> {
  progress("Waiting for your passkey");
  const c = await kit.connectWallet({ fresh: true, prompt: true });
  if (!c) throw new Error("No Ombrelle account found for this passkey.");
  return wallet(c.contractId);
}

function wallet(address: string): AgentWallet {
  return {
    kind: "passkey",
    address,
    async send(prepared, progress) {
      progress("Waiting for your passkey");
      const signed = await sign(prepared, address);
      progress("Settling on Stellar");
      return (await relay(signed)).hash;
    },
    async fund(progress) {
      progress("Sending you test funds");
      await post("/api/faucet", { address });
    },
    installGuard: (g) => installGuard(address, g),
    async call(func, progress) {
      progress("Preparing");
      return this.send(await authFor(func), progress);
    },
    installRules: (draft, progress) => installRules(address, draft, progress),
    removeRule: (rule) => ownerCall(address, "remove_context_rule", [u32(rule)]).then((r) => r.hash),
    disconnect: () => kit.disconnect(),
  };
}

/** Sign the entries that act for this account: one rule id per authorised call, all under the owner's rule. */
async function sign(p: Prepared, address: string): Promise<Pick<Prepared, "func" | "auth">> {
  const calls = (invocation: any): number => 1 + invocation.subInvocations.reduce((n: number, s: any) => n + calls(s), 0);
  const auth: string[] = [];
  for (const entry of p.auth) {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64") as any;
    const credentials = e.credentials.address ?? e.credentials.addressV2;
    const ours = credentials && Address.fromScAddress(credentials.address).toString() === address;
    auth.push(
      ours
        ? await kit.signAuthEntry(entry, {
            contextRuleIds: Array(calls(e.rootInvocation)).fill(OWNER_RULE),
            expiration: p.latest_ledger + 60,
          })
        : entry,
    );
  }
  return { func: p.func, auth };
}
const relay = async (signed: Pick<Prepared, "func" | "auth">) => landed(await submit("/api/relay", signed));

/**
 * A change to the account itself, signed by its owner. It goes through the kit's admin signing, which checks that the
 * passkey signs exactly this call. The kit normally takes an AssembledTransaction, but the SDK can't assemble one at
 * testnet's current rent (the fee overflows a uint32), so this hands it the same three things without the fee.
 */
async function ownerCall(account: string, fn: string, args: xdr.ScVal[]) {
  const func = invocation(account, fn, args);
  const prepared = await authFor(func);
  const auth = prepared.auth.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
  const call = {
    built: { operations: [{ type: "invokeHostFunction", func }] },
    simulationData: { result: { auth: [...auth] } },
    async signAuthEntries({
      authorizeEntry,
    }: {
      authorizeEntry: (e: xdr.SorobanAuthorizationEntry) => Promise<xdr.SorobanAuthorizationEntry>;
    }) {
      for (const i of auth.keys()) auth[i] = await authorizeEntry(auth[i]);
    },
  };
  await kit.signAdmin(call as unknown as Parameters<typeof kit.signAdmin>[0], {
    expiration: prepared.latest_ledger + 60,
    resolveContextRuleIds: async () => [OWNER_RULE],
  });
  return relay({ func: prepared.func, auth: auth.map((a) => a.toXDR("base64")) });
}

// ------------------------------------------------------------------ agent rules
const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
/** A Soroban struct: a map whose symbol keys are sorted. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: symbol(k), val: fields[k] })),
  );
/** Limits of the market_limits policy contract: what the agent may trade, per fill and per period. */
const marketLimits = (l: AgentLimits["market_limits"]) =>
  struct({
    allowed_trades: u32(l.allowed_trades),
    assets: xdr.ScVal.scvVec(
      l.assets.map((a) =>
        struct({
          underlying: u32(a.asset === "XLM" ? 0 : 1),
          max_size_per_fill: i128(a.max_size_per_fill),
          max_size_per_period: i128(a.max_size_per_period),
        }),
      ),
    ),
    max_premium_per_fill: i128(l.max_premium_per_fill),
    max_premium_per_period: i128(l.max_premium_per_period),
    period_ledgers: u32(l.period_ledgers),
    max_expiry: u64(l.max_expiry),
  });
/** Limits of the transfer_to policy contract: tokens may only go to the market, whatever the server answered. */
const transferLimits = (l: TransferLimits) =>
  struct({
    to: addr(CONTRACTS.market),
    max_per_transfer: i128(l.max_per_transfer),
    max_per_period: i128(l.max_per_period),
    period_ledgers: u32(l.period_ledgers),
  });

const signerOf = (publicKey: string) =>
  xdr.ScVal.scvVec([
    symbol("External"),
    addr(SMART_ACCOUNT.ed25519Verifier),
    xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(publicKey)),
  ]);
const ledgerAt = async (unix: number) => (await latestLedger()) + Math.ceil((unix - Date.now() / 1000) / LEDGER_SECONDS);

/** One rule, whose contract refuses every call but the three the guard needs (contracts/ombrelle_policy/loan_guard). */
async function installGuard(account: string, g: GuardTerms) {
  const terms = struct({
    market: addr(CONTRACTS.market),
    oracle: addr(CONTRACTS.oracleGuard),
    pool: addr(CONTRACTS.loanPool),
    usdc: addr(CONTRACTS.usdc),
    series: u32(g.series),
    underlying: u32(0),
    strike: i128(g.strike),
    expiry: u64(g.expiry),
    max_size: i128(g.size),
    trigger_price: i128(g.trigger),
    min_intrinsic_bps: u32(GUARD.minIntrinsicBps),
  });
  const { hash, value } = await ownerCall(account, "add_context_rule", [
    xdr.ScVal.scvVec([symbol("Default")]),
    xdr.ScVal.scvString("omb-loan"),
    u32(await ledgerAt(g.expiry + 3 * 86_400)), // the payout is repaid within minutes of the settlement
    xdr.ScVal.scvVec([signerOf(g.agentSigner)]),
    xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: addr(CONTRACTS.loanGuard), val: terms })]),
  ]);
  return { rule: Number(value.id), tx: hash };
}

/** One signature per contract the agent may touch: the market, and each token it has to pay or lock there. */
async function installRules(account: string, d: AgentDraft, progress: Progress) {
  const agent = signerOf(d.agentSigner);
  const validUntil = await ledgerAt(d.end + 86_400);
  const plan: { key: "market" | "usdc" | "xlm"; target: string; name: string; policy: string; limits: xdr.ScVal }[] = [
    {
      key: "market",
      target: CONTRACTS.market,
      name: d.ruleName,
      policy: CONTRACTS.marketLimits,
      limits: marketLimits(d.limits.market_limits),
    },
  ];
  if (d.limits.usdc_transfer)
    plan.push({
      key: "usdc",
      target: CONTRACTS.usdc,
      name: "omb-usdc",
      policy: CONTRACTS.transferTo,
      limits: transferLimits(d.limits.usdc_transfer),
    });
  if (d.limits.xlm_transfer)
    plan.push({
      key: "xlm",
      target: CONTRACTS.xlm,
      name: "omb-xlm",
      policy: CONTRACTS.transferTo,
      limits: transferLimits(d.limits.xlm_transfer),
    });

  const { rules, txs } = d.installed;
  for (const [i, r] of plan.entries()) {
    if (rules[r.key] >= 0) continue; // signed before an earlier attempt stopped
    progress(
      `Signature ${i + 1} of ${plan.length}: ${r.key === "market" ? "what it may trade" : `where your ${r.key.toUpperCase()} may go`}`,
    );
    const { hash, value } = await ownerCall(account, "add_context_rule", [
      xdr.ScVal.scvVec([symbol("CallContract"), addr(r.target)]),
      xdr.ScVal.scvString(r.name),
      u32(validUntil),
      xdr.ScVal.scvVec([agent]),
      xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: addr(r.policy), val: r.limits })]),
    ]);
    rules[r.key] = Number(value.id); // the id the account gave it: counting the rules is wrong once one was revoked
    txs.push(hash);
  }
  return { rules, txs };
}
