// Smart-account policy spike, end to end on testnet.
//
// 1. Deploy an OZ smart account (v0.8.0 WASM, the Smart Account Kit's) for
//    user1. Its owner signer is an ed25519 key standing in for the passkey.
// 2. Owner installs rule A (CallContract(market) + MarketLimitsPolicy),
//    rule B (CallContract(USDC) + TransferToPolicy to=market) and rule C
//    (CallContract(XLM) + TransferToPolicy to=market, for covered calls),
//    all with the agent's ed25519 key as the only signer and an expiry.
// 3. Fund the account with USDC and XLM.
// 4. The agent buys a put with fill_rfq, gasless through OpenZeppelin Channels.
// 5. Proofs of the limits: over-cap fill, disallowed side, USDC transfer to
//    another address, agent on the owner rule: all rejected in simulation; and
//    one over-cap fill submitted without preflight, failing on chain.
//
//   node scripts/policy-e2e.ts
import { nativeToScVal, xdr, Address } from "@stellar/stellar-sdk";
import { fillArgs, signQuote, type Quote } from "../shared/src/quote.ts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Contract, loadDeployment, loadEnv, MARKET_ERRORS, ROOT, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";
import {
  addContextRuleArgs, agentLimitsScVal, authContexts, entryAddress, toEntry, ed25519Signer, prepareAuth, SAK, signSmartAccountEntries, SimulationError,
  sorobanDataFor, struct, submitChannels, submitDirect, TRADES, transferLimitsScVal, type Invocation,
} from "../shared/src/smartaccount.ts";

loadEnv();
const d = loadDeployment();
const OUT = join(ROOT, "deployments", "testnet-agent.json");
const state: Record<string, any> = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
const save = () => writeFileSync(OUT, JSON.stringify(state, null, 2) + "\n");
const S = 10_000_000n;
const say = (...a: unknown[]) => console.log(...a);

function ensureIdentity(name: string) {
  if (spawnSync("stellar", ["keys", "address", name]).status !== 0) spawnSync("stellar", ["keys", "generate", name, "--network", "testnet"]);
}
ensureIdentity("ombrelle-user1-passkey");
const user1 = signer("ombrelle-user1");
const owner = signer("ombrelle-user1-passkey"); // stands in for the passkey
const agent = signer("ombrelle-agent", "AGENT_SECRET");
const mmSigner = signer("ombrelle-mm-signer");
const server = rpcServer();

function cli(args: string[]) {
  const r = spawnSync("stellar", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return { out: r.stdout.trim(), hash: r.stderr.match(/transaction[^\n]*?([0-9a-f]{64})/i)?.[1] ?? r.stderr.match(/tx\/([0-9a-f]{64})/)?.[1] };
}

// ---------------------------------------------------------------- 1. account
if (!state.smart_account || state.market !== d.market) {
  for (const k of Object.keys(state)) delete state[k];
  const signers = JSON.stringify([{ External: [SAK.ed25519Verifier, Buffer.from(owner.rawPublicKey()).toString("hex")] }]);
  const r = cli(["contract", "deploy", "--network", "testnet", "--source", "ombrelle-user1", "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"]);
  state.smart_account = r.out.split("\n").at(-1);
  state.market = d.market;
  state.owner_signer = owner.publicKey();
  state.agent_signer = agent.publicKey();
  state.txs = { deploy_account: r.hash ?? null };
  save();
  say("smart account deployed", state.smart_account);
}
const ACCOUNT: string = state.smart_account;
printAccountToAdd(ACCOUNT, "policy-e2e");

/** Owner (Default rule 0) signs an admin call on the account itself, user1 pays the fee. */
async function ownerCall(fn: string, args: xdr.ScVal[]) {
  const inv: Invocation = { contract: ACCOUNT, fn, args };
  const { auth, latest } = await prepareAuth(inv, user1.publicKey());
  const signed = await signSmartAccountEntries(auth, ACCOUNT, [owner], [0], latest + 100);
  return submitDirect(inv, signed, user1);
}

// ------------------------------------------------------------------ 2. rules
const latest = (await server.getLatestLedger()).sequence;
const now = Math.floor(Date.now() / 1000);
if (!state.rules) {
  const validUntil = latest + 30 * 17_280; // 30 days
  const maxExpiry = now + 30 * 86_400;
  const limits = agentLimitsScVal({
    allowedTrades: TRADES.BUY_PUT | TRADES.SELL_COVERED_CALL,
    assets: [
      { underlying: 0, maxSizePerFill: 2_000n * S, maxSizePerPeriod: 5_000n * S },
      { underlying: 1, maxSizePerFill: S / 100n, maxSizePerPeriod: S / 20n },
    ],
    maxPremiumPerFill: 20n * S,
    maxPremiumPerPeriod: 50n * S,
    periodLedgers: 7 * 17_280,
    maxExpiry,
  });
  const agentSigner = ed25519Signer(agent.publicKey());
  state.rules = {};
  state.limits = { allowed: ["buy_put", "sell_covered_call"], xlm_per_fill: 2000, xlm_per_week: 5000, btc_per_fill: 0.01, premium_per_fill: 20, premium_per_week: 50, max_expiry: maxExpiry, valid_until_ledger: validUntil };
  for (const [key, target, policy, params] of [
    ["A_market", d.market, d.policy_market_limits, limits],
    ["B_usdc", d.usdc, d.policy_transfer_to, transferLimitsScVal({ to: d.market, maxPerTransfer: 25n * S, maxPerPeriod: 60n * S, periodLedgers: 7 * 17_280 })],
    ["C_xlm", d.xlm, d.policy_transfer_to, transferLimitsScVal({ to: d.market, maxPerTransfer: 2_000n * S, maxPerPeriod: 5_000n * S, periodLedgers: 7 * 17_280 })],
  ] as const) {
    const r = await ownerCall("add_context_rule", addContextRuleArgs({ target, name: `agent-${key}`, validUntil, signers: [agentSigner], policies: [[policy, params]] }));
    const rule: any = (r.result as any).returnValue ? scValToNativeSafe((r.result as any).returnValue) : null;
    state.rules[key] = rule?.id ?? null;
    state.txs[`add_rule_${key}`] = r.hash;
    save();
    say(`rule ${key} -> id ${state.rules[key]}`, txUrl(r.hash));
  }
}
import { scValToNative } from "@stellar/stellar-sdk";
function scValToNativeSafe(v: xdr.ScVal) {
  try {
    return scValToNative(v);
  } catch {
    return null;
  }
}
const RULE = state.rules as { A_market: number; B_usdc: number; C_xlm: number };

// ------------------------------------------------------------------ 3. fund
if (!state.txs.fund_usdc) {
  state.txs.fund_usdc = cli(["contract", "invoke", "--network", "testnet", "--source", "ombrelle-user1", "--id", d.usdc, "--", "transfer", "--from", user1.publicKey(), "--to", ACCOUNT, "--amount", String(200n * S)]).hash;
  state.txs.fund_xlm = cli(["contract", "invoke", "--network", "testnet", "--source", "ombrelle-user1", "--id", d.xlm, "--", "transfer", "--from", user1.publicKey(), "--to", ACCOUNT, "--amount", String(2_500n * S)]).hash;
  save();
  say("funded 200 USDC + 2500 XLM", txUrl(state.txs.fund_usdc), txUrl(state.txs.fund_xlm));
}

// -------------------------------------------------------- 4. agent buys a put
const indexer = process.env.INDEXER_URL ?? "http://localhost:8782";
async function pickPut(): Promise<any> {
  const spot7 = BigInt(await (await Contract.connect(d.oracle_guard, {}, d.admin)).read("spot", { underlying: 0 })) / 10_000_000n;
  const series = ((await (await fetch(`${indexer}/series?asset=XLM&kind=put&status=live`)).json()) as any).series as any[];
  const usable = series.filter((s) => s.expiry > now + 12 * 3600 && s.expiry <= state.limits.max_expiry);
  usable.sort((a, b) => a.expiry - b.expiry || Math.abs(Number(BigInt(a.strike.replace(".", "")) - spot7 * 95n / 100n)) - Math.abs(Number(BigInt(b.strike.replace(".", "")) - spot7 * 95n / 100n)));
  return usable[0];
}

/** fill_rfq invocation with the maker's signature (fixed price, quoter not involved). */
async function fillInvocation(q: { series: any; side: 0 | 1; size: bigint; premium: bigint; nonce: bigint; validUntil: number }): Promise<Invocation> {
  const quote: Quote = {
    maker: d.maker,
    instrument: { type: "Put", legs: [q.series.id] },
    side: q.side,
    size: q.size,
    premium: q.premium,
    validUntil: q.validUntil,
    nonce: q.nonce,
    taker: ACCOUNT,
    underlying: q.series.asset === "XLM" ? 0 : 1,
    expiry: q.series.expiry,
  };
  return { contract: d.market, fn: "fill_rfq", args: fillArgs(ACCOUNT, quote, signQuote(d.market, quote, mmSigner)) };
}

const ruleFor = (ctx: string) => (ctx.startsWith(d.market) ? RULE.A_market : ctx.startsWith(d.usdc) ? RULE.B_usdc : ctx.startsWith(d.xlm) ? RULE.C_xlm : -1);

/** Agent-signed auth for `inv` (rule ids derived from the auth contexts). */
async function agentAuth(inv: Invocation, signers = [agent], forceRules?: number[]) {
  const { auth, latest } = await prepareAuth(inv, agent.publicKey());
  const entry = auth.map(toEntry).find((a) => entryAddress(a) === ACCOUNT)!;
  const ctxs = authContexts(entry);
  const rules = forceRules ?? ctxs.map(ruleFor);
  return { auth: await signSmartAccountEntries(auth, ACCOUNT, signers, rules, latest + 60), ctxs, rules };
}

const series = await pickPut();
if (!series) throw new Error("no live XLM put series found in the indexer");
say("series", series.id, series.strike, series.expiry_iso);
const baseNonce = BigInt(Date.now()) * 1000n;
const validUntil = now + 300;

if (!state.txs.agent_fill_channels) {
  const inv = await fillInvocation({ series, side: 0, size: 500n * S, premium: 2n * S, nonce: baseNonce, validUntil });
  const { auth, ctxs, rules } = await agentAuth(inv);
  say("auth contexts", ctxs, "rules", rules);
  const r = await submitChannels(inv, auth);
  state.txs.agent_fill_channels = r.hash;
  state.agent_fill = { series: series.id, strike: series.strike, expiry: series.expiry_iso, size: "500", premium_usdc: "2", relayer_status: r.status };
  save();
  say("agent bought a 500 XLM put, gasless via Channels:", txUrl(r.hash!), r.status);
}

// --------------------------------------------------------------- 5. proofs
const POLICY_A = ["", "NotInstalled", "AlreadyInstalled", "OnlyCallContract", "InvalidLimits", "NoSigner", "FunctionNotAllowed", "BadArguments", "WrongTaker", "TradeNotAllowed", "AssetNotAllowed", "SizePerFillExceeded", "SizePerPeriodExceeded", "PremiumPerFillExceeded", "PremiumPerPeriodExceeded", "ExpiryTooLate", "HistoryFull"];
const POLICY_B = ["", "NotInstalled", "AlreadyInstalled", "OnlyCallContract", "InvalidLimits", "NoSigner", "FunctionNotAllowed", "BadArguments", "WrongSender", "RecipientNotAllowed", "PerTransferExceeded", "PerPeriodExceeded", "HistoryFull"];
const ACCOUNT_ERRORS: Record<number, string> = { 3000: "ContextRuleNotFound", 3002: "UnvalidatedContext", 3003: "ExternalVerificationFailed", 3005: "PastValidUntil", 3016: "UnauthorizedSigner" };
/** Contract errors from the simulation's diagnostic events, attributed to their contract. */
function explain(e: SimulationError): string {
  const name = (x: { contract: string; code: number }) =>
    x.contract === d.policy_market_limits ? `MarketLimitsPolicy.${POLICY_A[x.code]}`
    : x.contract === d.policy_transfer_to ? `TransferToPolicy.${POLICY_B[x.code]}`
    : x.contract === ACCOUNT ? `SmartAccount#${x.code}${ACCOUNT_ERRORS[x.code] ? "." + ACCOUNT_ERRORS[x.code] : ""}`
    : `${x.contract.slice(0, 8)}#${x.code}`;
  return e.errors.length ? e.errors.map(name).join(" -> ") : e.raw.slice(0, 120);
}

const proofs: Record<string, string> = {};
async function expectReject(label: string, inv: Invocation, signers = [agent], forceRules?: number[]) {
  try {
    const { auth } = await agentAuth(inv, signers, forceRules);
    await sorobanDataFor(inv, auth, agent.publicKey());
    proofs[label] = "NOT REJECTED (unexpected)";
  } catch (e: any) {
    proofs[label] = e instanceof SimulationError ? `rejected: ${explain(e)}` : `rejected: ${String(e.message).slice(0, 160)}`;
  }
  say(label, "=>", proofs[label]);
}

// a) over the per-fill size cap (3000 XLM > 2000)
await expectReject("over_cap_size", await fillInvocation({ series, side: 0, size: 3_000n * S, premium: 2n * S, nonce: baseNonce + 1n, validUntil }));
// b) over the per-fill premium cap (21 USDC > 20)
await expectReject("over_cap_premium", await fillInvocation({ series, side: 0, size: 500n * S, premium: 21n * S, nonce: baseNonce + 2n, validUntil }));
// c) disallowed side: writing a put
await expectReject("disallowed_side_sell_put", await fillInvocation({ series, side: 1, size: 100n * S, premium: S, nonce: baseNonce + 3n, validUntil }));
// d) USDC transfer to another address (the agent itself) under rule B
await expectReject("usdc_transfer_elsewhere", {
  contract: d.usdc,
  fn: "transfer",
  args: [new Address(ACCOUNT).toScVal(), new Address(user1.publicKey()).toScVal(), nativeToScVal(10n * S, { type: "i128" })],
});
// e) agent tries the owner's Default rule (id 0) to move USDC freely
await expectReject(
  "agent_on_owner_rule",
  { contract: d.usdc, fn: "transfer", args: [new Address(ACCOUNT).toScVal(), new Address(user1.publicKey()).toScVal(), nativeToScVal(10n * S, { type: "i128" })] },
  [agent],
  [0],
);
state.proofs = proofs;
save();

// f) one over-cap fill submitted WITHOUT preflight: fails on chain
if (!state.txs.failed_over_cap_onchain) {
  const nonce = baseNonce + 10n;
  const ok = await fillInvocation({ series, side: 0, size: 100n * S, premium: S, nonce, validUntil });
  const okAuth = (await agentAuth(ok)).auth;
  const data = await sorobanDataFor(ok, okAuth, agent.publicKey()); // footprint of a valid fill (same keys)
  const over = await fillInvocation({ series, side: 0, size: 2_500n * S, premium: S, nonce, validUntil });
  const overAuth = (await agentAuth(over)).auth;
  try {
    const r = await submitDirect(over, overAuth, agent, { skipSimulation: data });
    state.txs.failed_over_cap_onchain = r.hash;
    say("over-cap fill submitted:", txUrl(r.hash), r.status);
  } catch (e: any) {
    say("over-cap submit error:", String(e.message).slice(0, 300));
  }
  save();
}
say(JSON.stringify(state, null, 2));
