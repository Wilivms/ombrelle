/** Passkey smart account (Smart Account Kit): no seed phrase, no fees. Every write goes through the gateway's relay. */
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { IndexedDBStorage, SmartAccountKit } from "smart-account-kit";
import { post } from "../api.ts";
import { CONTRACTS, GATEWAY, PASSPHRASE, RPC_URL, SMART_ACCOUNT } from "../config.ts";
import { address as addr, authFor, confirmed, i128, invocation, latestLedger, read, u32, u64 } from "./chain.ts";
import type { AgentDraft, AgentWallet, Prepared, Progress } from "./types.ts";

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
      return { success: true, hash: await relay({ func, auth }) };
    } catch (e) {
      return { success: false, error: (e as Error).message };
    }
  };

/** The owner's own rule, created with the account: any call, signed by the passkey. */
const OWNER_RULE = 0;
const LEDGER_SECONDS = 5;
const WEEK_LEDGERS = (7 * 86_400) / LEDGER_SECONDS;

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
      return relay(signed);
    },
    async fund(progress) {
      progress("Sending you test funds");
      await post("/api/faucet", { address });
    },
    installRules: (draft, progress) => installRules(address, draft, progress),
    removeRule: (rule) => ownerCall(address, "remove_context_rule", [u32(rule)]),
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
async function relay(signed: Pick<Prepared, "func" | "auth">): Promise<string> {
  const { hash } = await post<{ hash: string }>("/api/relay", signed);
  return confirmed(hash);
}
/**
 * A change to the account itself, signed by its owner. It goes through the kit's admin signing, which checks that the
 * passkey signs exactly this call. The kit normally takes an AssembledTransaction, but the SDK can't assemble one at
 * testnet's current rent (the fee overflows a uint32), so this hands it the same three things without the fee.
 */
async function ownerCall(account: string, fn: string, args: xdr.ScVal[]): Promise<string> {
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
const TRADE_BIT = { buy_put: 1, sell_covered_call: 8 } as const;
/** The agent rolls a policy at most twice a week; one more roll of headroom (agent/src/planner.ts, ruleCaps). */
const ROLLS_PER_WEEK = 3;

/** Limits of the market_limits policy contract: what the agent may trade, per fill and per week. */
const marketLimits = (d: AgentDraft) =>
  struct({
    allowed_trades: u32(d.trades.reduce((bits, t) => bits | TRADE_BIT[t], 0)),
    assets: xdr.ScVal.scvVec([
      struct({
        underlying: u32(d.asset === "XLM" ? 0 : 1),
        max_size_per_fill: i128(d.size),
        max_size_per_period: i128(d.size * ROLLS_PER_WEEK),
      }),
    ]),
    max_premium_per_fill: i128(d.weeklyBudget),
    max_premium_per_period: i128(d.weeklyBudget * 2),
    period_ledgers: u32(WEEK_LEDGERS),
    max_expiry: u64(d.end + 86_400),
  });
/** Limits of the transfer_to policy contract: tokens may only go to the market. */
const transferLimits = (perTransfer: number, perWeek: number) =>
  struct({
    to: addr(CONTRACTS.market),
    max_per_transfer: i128(perTransfer),
    max_per_period: i128(perWeek),
    period_ledgers: u32(WEEK_LEDGERS),
  });

/** One signature per contract the agent may touch: the market, and each token it has to pay or lock there. */
async function installRules(account: string, d: AgentDraft, progress: Progress) {
  const agent = xdr.ScVal.scvVec([
    symbol("External"),
    addr(SMART_ACCOUNT.ed25519Verifier),
    xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(d.agentSigner)),
  ]);
  const validUntil = (await latestLedger()) + Math.ceil((d.end + 86_400 - Date.now() / 1000) / LEDGER_SECONDS);
  const plan: { key: "market" | "usdc" | "xlm"; target: string; name: string; policy: string; limits: xdr.ScVal }[] = [
    { key: "market", target: CONTRACTS.market, name: d.ruleName, policy: CONTRACTS.marketLimits, limits: marketLimits(d) },
  ];
  if (d.trades.includes("buy_put"))
    plan.push({
      key: "usdc",
      target: CONTRACTS.usdc,
      name: "omb-usdc",
      policy: CONTRACTS.transferTo,
      limits: transferLimits(d.weeklyBudget, d.weeklyBudget * 2),
    });
  if (d.trades.includes("sell_covered_call"))
    plan.push({
      key: "xlm",
      target: CONTRACTS.xlm,
      name: "omb-xlm",
      policy: CONTRACTS.transferTo,
      limits: transferLimits(d.size, d.size * ROLLS_PER_WEEK),
    });

  const rules = { market: -1, usdc: -1, xlm: -1 };
  const txs: string[] = [];
  for (const [i, r] of plan.entries()) {
    progress(
      `Signature ${i + 1} of ${plan.length}: ${r.key === "market" ? "what it may trade" : `where your ${r.key.toUpperCase()} may go`}`,
    );
    rules[r.key] = Number(await read(account, "get_context_rules_count", [])); // ids are given in order and never reused
    txs.push(
      await ownerCall(account, "add_context_rule", [
        xdr.ScVal.scvVec([symbol("CallContract"), addr(r.target)]),
        xdr.ScVal.scvString(r.name),
        u32(validUntil),
        xdr.ScVal.scvVec([agent]),
        xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: addr(r.policy), val: r.limits })]),
      ]),
    );
  }
  return { rules, txs };
}
