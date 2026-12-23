// Live check that a policy can only be cancelled by its owner (docs/api.md, POST /policies/:id/cancel).
//
// 1. A throwaway smart account (an ed25519 owner key stands in for the passkey), funded by the public faucet.
// 2. A policy drafted through the public gateway, its market rule signed by the owner, then activated.
// 3. A stranger's cancel (no proof, the policy id is public): must be refused (409 rule_still_installed).
// 4. The owner removes the rule on-chain (remove_context_rule), then cancels: must be accepted.
//
//   node scripts/revoke-check.ts [--base https://merry-measured-bulldog.eur-1.aiven.app]
import { Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { loadDeployment, signer, txUrl } from "../shared/src/chain.ts";
import {
  addContextRuleArgs, agentLimitsScVal, ed25519Signer, prepareAuth, SAK, signSmartAccountEntries, submitDirect, TRADES, type Invocation,
} from "../shared/src/smartaccount.ts";

const arg = (k: string, def: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : def);
const BASE = arg("--base", "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/+$/, "");
const d = loadDeployment();
const S = 10_000_000n;
const payer = signer("ombrelle-user1"); // pays the owner's transaction fees
const owner = Keypair.random(); // stands in for the passkey; thrown away
const out: Record<string, unknown> = {};
const say = (msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...f }));

async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "user-agent": "ombrelle-revoke-check" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
}

// 1. account
const signers = JSON.stringify([{ External: [SAK.ed25519Verifier, Buffer.from(owner.rawPublicKey()).toString("hex")] }]);
const dep = spawnSync("stellar", ["contract", "deploy", "--network", "testnet", "--source", "ombrelle-user1", "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"], { encoding: "utf8" });
if (dep.status !== 0) throw new Error(`deploy failed: ${dep.stderr.slice(-300)}`);
const ACCOUNT = dep.stdout.trim().split("\n").at(-1)!;
say("smart account", { account: ACCOUNT });
const fund = await api("/api/faucet", { address: ACCOUNT });
say("faucet", { status: fund.status, txs: fund.body?.txs ?? fund.body });

async function ownerCall(fn: string, args: xdr.ScVal[]) {
  const inv: Invocation = { contract: ACCOUNT, fn, args };
  const { auth, latest } = await prepareAuth(inv, payer.publicKey());
  const signed = await signSmartAccountEntries(auth, ACCOUNT, [owner], [0], latest + 100);
  return submitDirect(inv, signed, payer);
}

// 2. draft, rule, activate
const end = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
const intent = await api("/api/agent/intent", { sentence: `protect 100 XLM until ${end}, budget 2 USDC per week`, account: ACCOUNT });
if (intent.body?.decision !== "policy") throw new Error(`intent: ${intent.status} ${JSON.stringify(intent.body).slice(0, 300)}`);
const id: string = intent.body.policy.id;
say("draft", { policy: id, rule_name: intent.body.rule_name, message: intent.body.message, covers: intent.body.pricing?.covers });
const latest = (await (await import("../shared/src/chain.ts")).rpcServer().getLatestLedger()).sequence;
const limits = agentLimitsScVal({
  allowedTrades: TRADES.BUY_PUT,
  assets: [{ underlying: 0, maxSizePerFill: 200n * S, maxSizePerPeriod: 500n * S }],
  maxPremiumPerFill: 5n * S,
  maxPremiumPerPeriod: 10n * S,
  periodLedgers: 7 * 17_280,
  maxExpiry: Math.floor(Date.now() / 1000) + 30 * 86_400,
});
const add = await ownerCall("add_context_rule", addContextRuleArgs({
  target: d.market, name: intent.body.rule_name, validUntil: latest + 30 * 17_280, signers: [ed25519Signer(intent.body.agent_signer)], policies: [[d.policy_market_limits, limits]],
}));
const rule = Number((scValToNative((add.result as any).returnValue) as any).id);
out.add_rule_tx = add.hash;
say("owner signed the market rule", { rule, tx: txUrl(add.hash) });
const act = await api(`/api/agent/policies/${id}/activate`, { rules: { market: rule } });
say("activate", { status: act.status, policy_status: act.body?.status, error: act.body?.error });
if (act.status !== 200) throw new Error("activate failed");

// 3. a stranger's cancel: refused while the rule is on the account
const stranger = await api(`/api/agent/policies/${id}/cancel`, {});
say("stranger's cancel", { status: stranger.status, body: stranger.body });
const stillActive = (await api(`/api/agent/policies/${id}`)).body?.status;
if (stranger.status !== 409 || stillActive !== "active") throw new Error(`stranger's cancel was not refused (${stranger.status}, policy ${stillActive})`);

// 4. the owner revokes on-chain, then cancels
const rm = await ownerCall("remove_context_rule", [nativeToScVal(rule, { type: "u32" })]);
out.remove_rule_tx = rm.hash;
say("owner removed the rule", { tx: txUrl(rm.hash) });
const mine = await api(`/api/agent/policies/${id}/cancel`, {});
say("owner's cancel", { status: mine.status, policy_status: mine.body?.status, error: mine.body?.error });
if (mine.status !== 200 || mine.body?.status !== "cancelled") throw new Error("the owner's cancel failed");
console.log(JSON.stringify({ ok: true, account: ACCOUNT, policy: id, stranger_status: stranger.status, stranger_error: stranger.body?.error, ...out }));
