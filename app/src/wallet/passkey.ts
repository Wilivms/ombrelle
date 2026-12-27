/** Passkey smart account (Smart Account Kit): no seed phrase, no fees. Every write goes through the gateway's relay. */
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { IndexedDBStorage, SmartAccountKit } from "smart-account-kit";
import { post, submit } from "../api.ts";
import { CONTRACTS, GATEWAY, PASSPHRASE, RPC_URL, SMART_ACCOUNT } from "../config.ts";
import { address as addr, authFor, i128, invocation, landed, latestLedger, read, u32, u64 } from "./chain.ts";
import { addSignature, keyFrom, PRF_INPUT, same, signerFor, type SecondKey } from "./quantum.ts";
import { GUARD } from "../loan.ts";
import type { AgentDraft, AgentLimits, AgentWallet, GuardTerms, Prepared, Progress, TransferLimits } from "./types.ts";

/** Set while a second key is needed: the next touch of the passkey also gives the secret behind it. */
let wantsSecret = false;
/** The last thing the passkey signed, and that secret. Used once, right after. */
let touched: { challenge: Uint8Array; secret?: Uint8Array } | undefined;
const fromBase64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Every new passkey is asked to be able to give that secret: many can't start later. */
const newPasskey: typeof startRegistration = (options) =>
  startRegistration({
    ...options,
    optionsJSON: { ...options.optionsJSON, extensions: { ...options.optionsJSON.extensions, prf: {} } as object },
  });

const askPasskey: typeof startAuthentication = async (options) => {
  touched = undefined;
  if (!wantsSecret) return startAuthentication(options);
  const extensions = { ...options.optionsJSON.extensions, prf: { eval: { first: PRF_INPUT } } } as object;
  const answer = await startAuthentication({ ...options, optionsJSON: { ...options.optionsJSON, extensions } });
  const results = answer.clientExtensionResults as { prf?: { results?: { first?: BufferSource } } };
  const first = results.prf?.results?.first;
  touched = {
    challenge: fromBase64Url(options.optionsJSON.challenge),
    secret:
      first &&
      (ArrayBuffer.isView(first) ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength) : new Uint8Array(first)),
  };
  delete results.prf; // the kit has no use for the secret, and must not store it
  return answer;
};

const kit = new SmartAccountKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  accountWasmHash: SMART_ACCOUNT.wasmHash,
  webauthnVerifierAddress: SMART_ACCOUNT.webauthnVerifier,
  ed25519VerifierAddress: SMART_ACCOUNT.ed25519Verifier,
  rpName: "Ombrelle",
  relayerUrl: `${GATEWAY}/api/relay`,
  storage: new IndexedDBStorage(),
  webAuthn: { startRegistration: newPasskey, startAuthentication: askPasskey },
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
    hasSecondKey: async () => {
      second = undefined; // it may have been removed in another tab
      return !!(await secondKeyOf(address));
    },
    addSecondKey: (progress) => addSecondKey(address, progress),
    removeSecondKey: async (progress) => {
      const key = await secondKeyOf(address);
      if (!key) throw new Error("This account has no second key.");
      progress("Waiting for your passkey");
      const { hash } = await ownerCall(address, "remove_signer", [u32(OWNER_RULE), u32(key.signer)]);
      second = undefined;
      return hash;
    },
    disconnect: () => {
      second = undefined;
      return kit.disconnect();
    },
  };
}

// ------------------------------------------------------------------ the second key (quantum.ts)
/** The second key the account asks for, read from its owner's rule. Once found it is kept: signing must not wait for it twice. */
let second: { account: string; id: Uint8Array; signer: number } | undefined;
document.addEventListener("visibilitychange", () => {
  second = undefined; // back from another tab, which may have changed it
});
async function secondKeyOf(account: string) {
  if (second?.account === account) return second;
  const rule = await read(account, "get_context_rule", [u32(OWNER_RULE)]);
  const at = rule.signers.findIndex((s: unknown[]) => s[0] === "External" && s[1] === CONTRACTS.mldsaVerifier);
  second = at < 0 ? undefined : { account, id: new Uint8Array(rule.signers[at][2]), signer: Number(rule.signer_ids[at]) };
  return second;
}

const NO_SECRET =
  "This passkey can't make a second key in this browser. A new account can, with a passkey saved in iCloud Keychain or Google Password Manager. Nothing was changed.";
/** The key behind the passkey's last touch. */
async function touchedKey(): Promise<{ key: SecondKey; challenge: Uint8Array }> {
  const t = touched;
  touched = undefined;
  if (!t?.secret) throw new Error(NO_SECRET);
  return { key: await keyFrom(t.secret), challenge: t.challenge };
}

/** Have the passkey sign, and add the second signature when the account asks for one. What the passkey signs is the digest both must sign. */
async function withSecondKey(
  account: string,
  passkeySigns: () => Promise<xdr.SorobanAuthorizationEntry>,
): Promise<xdr.SorobanAuthorizationEntry> {
  const wanted = await secondKeyOf(account);
  if (!wanted) return passkeySigns();
  wantsSecret = true;
  try {
    const entry = await passkeySigns();
    const { key, challenge } = await touchedKey();
    if (!same(key.id, wanted.id)) throw new Error("This passkey doesn't give the second key this account asks for.");
    const credentials = (entry as any).credentials.address ?? (entry as any).credentials.addressV2;
    credentials.signature = addSignature(credentials.signature, signerFor(CONTRACTS.mldsaVerifier, key.id), key.sign(challenge));
    return entry;
  } finally {
    wantsSecret = false;
  }
}

/**
 * Two touches. The first makes the key and has the live verifier check a signature from it; the second signs the change, and must
 * give the same key again. Only then is it sent: from there on the account refuses anything without both signatures.
 */
async function addSecondKey(account: string, progress: Progress): Promise<string> {
  if (await secondKeyOf(account)) throw new Error("This account already has its second key.");
  wantsSecret = true;
  try {
    progress("Touch 1 of 2: making the key");
    await askPasskey({
      optionsJSON: {
        challenge: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=/g, ""),
        rpId: location.hostname,
        userVerification: "required",
        allowCredentials: [{ id: kit.credentialId!, type: "public-key" }],
      },
    });
    const { key, challenge } = await touchedKey();
    progress("Checking it on Stellar");
    const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(b as Uint8Array<ArrayBuffer>);
    await read(CONTRACTS.mldsaVerifier, "verify", [bytes(challenge), bytes(key.id), bytes(key.sign(challenge))]);
    progress("Touch 2 of 2: adding it to your account");
    const signer = signerFor(CONTRACTS.mldsaVerifier, key.id);
    const { hash } = await ownerCall(account, "add_signer", [u32(OWNER_RULE), signer], async () => {
      if (!same((await touchedKey()).key.id, key.id))
        throw new Error("The passkey gave two different keys. Nothing was changed.");
      progress("Settling on Stellar");
    });
    return hash;
  } finally {
    wantsSecret = false;
  }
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
        ? (
            await withSecondKey(address, () =>
              kit.signAuthEntry(e as xdr.SorobanAuthorizationEntry, {
                contextRuleIds: Array(calls(e.rootInvocation)).fill(OWNER_RULE),
                expiration: p.latest_ledger + 60,
              }),
            )
          ).toXDR("base64")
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
async function ownerCall(account: string, fn: string, args: xdr.ScVal[], beforeSending?: () => Promise<void>) {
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
      for (const i of auth.keys()) auth[i] = await withSecondKey(account, () => authorizeEntry(auth[i]));
    },
  };
  await kit.signAdmin(call as unknown as Parameters<typeof kit.signAdmin>[0], {
    expiration: prepared.latest_ledger + 60,
    resolveContextRuleIds: async () => [OWNER_RULE],
  });
  await beforeSending?.();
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
