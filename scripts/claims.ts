// What we claim, and how to check it without trusting us (DECISIONS E34).
//   node scripts/claims.ts           copy claims.json to the site, and write CLAIMS.md and the site's llms.txt from it
//   node scripts/claims.ts --check   run every check now (scripts/verify.ts does it too)
// A check only reads public servers: Stellar's RPC and Horizon, GitHub, our own API. No key.
import { readFileSync, writeFileSync } from "node:fs";
import { Account, Address, Contract, nativeToScVal, Networks, Operation, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";

const ROOT = new URL("..", import.meta.url).pathname;
const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const REPO = "https://github.com/Wilivms/ombrelle";

export type Check =
  /** a transaction and whether it must have succeeded */
  | { type: "tx"; hash: string; successful: boolean }
  /** a contract and the SHA-256 of the code it must run */
  | { type: "code"; contract: string; sha256: string }
  /** a value in a JSON answer: `path` "a.b.0.c" compared with `is`, or at least `min` */
  | { type: "json"; url: string; path: string; is?: unknown; min?: number; max?: number }
  /** a value in a file of this repository */
  | { type: "file"; file: string; path: string; is?: unknown; min?: number; max?: number }
  /** a read-only contract call: `path` in its answer */
  | { type: "call"; contract: string; fn: string; args?: { type: "address" | "u32" | "u64"; value: string | number }[]; path: string; is?: unknown; min?: number; max?: number };
export interface Claim {
  id: string;
  /** the judging criterion it bears on */
  criterion: "Working product" | "Innovation" | "Market fit" | "Code quality";
  claim: string;
  /** what it doesn't mean */
  limit?: string;
  see: string[];
  checks: Check[];
}
export const load = (): { project: Record<string, any>; claims: Claim[]; not_claimed: string[] } => JSON.parse(readFileSync(`${ROOT}claims.json`, "utf8"));

const at = (o: any, path: string) => (path ? path.split(".").reduce((x, k) => x?.[k], o) : o);
const same = (v: any, c: { is?: unknown; min?: number; max?: number }) =>
  (c.is === undefined || String(v) === String(c.is)) && (c.min === undefined || Number(v) >= c.min) && (c.max === undefined || Number(v) <= c.max) && v !== undefined;
/** A public server that refuses to answer (rate limit, outage): the claim is then neither proven nor disproven. */
class NoAnswer extends Error {}
async function json(url: string, tries = 3, token = process.env.GITHUB_TOKEN): Promise<any> {
  const github = url.startsWith("https://api.github.com/") && token;
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json", ...(github ? { authorization: `Bearer ${github}` } : {}) } }).catch((e) => e as Error);
  if (github && !(r instanceof Error) && r.status === 401) return json(url, tries, ""); // a token GitHub doesn't know: ask without it
  const refused = r instanceof Error || r.status === 403 || r.status === 429 || r.status >= 500;
  if (!refused) return r.json();
  if (tries > 1) {
    await new Promise((f) => setTimeout(f, 2_000));
    return json(url, tries - 1, token);
  }
  throw new NoAnswer(`${new URL(url).host} doesn't answer: ${r instanceof Error ? r.message : `HTTP ${r.status}`}`);
}
const server = new rpc.Server(RPC);

/** Run one check: whether it holds, and what was found. */
export async function run(c: Check): Promise<{ ok: boolean; found: string; noAnswer?: boolean }> {
  if (c.type === "tx") {
    const t = await json(`${HORIZON}/transactions/${c.hash}`);
    return { ok: t.successful === c.successful, found: `${c.hash.slice(0, 8)}… ${t.successful === undefined ? "not found" : t.successful ? "succeeded" : "failed"} ${t.created_at ?? ""}` };
  }
  if (c.type === "code") {
    const { entries } = await server.getLedgerEntries(new Contract(c.contract).getFootprint());
    return { ok: !!entries[0]?.val.toXDR("hex").includes(c.sha256), found: `${c.contract.slice(0, 6)}… runs ${c.sha256.slice(0, 12)}…` };
  }
  if (c.type === "call") {
    const args = (c.args ?? []).map((a) => (a.type === "address" ? new Address(String(a.value)).toScVal() : nativeToScVal(a.type === "u64" ? BigInt(a.value) : a.value, { type: a.type })));
    const tx = new TransactionBuilder(new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.invokeContractFunction({ contract: c.contract, function: c.fn, args })).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return { ok: false, found: sim.error.slice(0, 120) };
    const v = at(scValToNative(sim.result!.retval), c.path);
    return { ok: same(v, c), found: `${c.fn} → ${c.path || "answer"} = ${String(v)}` };
  }
  const v = at(c.type === "json" ? await json(c.url) : JSON.parse(readFileSync(ROOT + c.file, "utf8")), c.path);
  return { ok: same(v, c), found: `${c.path} = ${typeof v === "object" ? JSON.stringify(v)?.slice(0, 80) : String(v)}` };
}

/** What each contract is, from the deployment files. */
const NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(JSON.parse(readFileSync(`${ROOT}deployments/testnet.json`, "utf8")) as Record<string, unknown>).filter(([, v]) => typeof v === "string" && /^C[A-Z2-7]{55}$/.test(v)).map(([k, v]) => [v as string, k.replace(/_/g, " ")]),
);

const command = (c: Check) =>
  c.type === "tx" ? `[transaction \`${c.hash.slice(0, 8)}…\`](https://stellar.expert/explorer/testnet/tx/${c.hash}) ${c.successful ? "succeeded" : "**failed, on purpose**"}`
  : c.type === "code" ? `[\`${c.contract.slice(0, 8)}…\`](https://stellar.expert/explorer/testnet/contract/${c.contract}) runs code \`${c.sha256.slice(0, 12)}…\`${NAMES[c.contract] ? ` (${NAMES[c.contract]})` : ""}`
  : c.type === "call" ? `\`${c.fn}\` on [\`${c.contract.slice(0, 8)}…\`](https://stellar.expert/explorer/testnet/contract/${c.contract}): \`${c.path}\` ${c.is !== undefined ? `is \`${c.is}\`` : `≥ ${c.min}`}`
  : `\`${c.path}\` in ${c.type === "json" ? `[${new URL(c.url).pathname}](${c.url})` : `[${c.file}](${c.file})`} ${c.is !== undefined ? `is \`${c.is}\`` : c.min !== undefined ? `≥ ${c.min}` : c.max !== undefined ? `≤ ${c.max}` : "is filled in"}`;

function publish() {
  const { project, claims, not_claimed } = load();
  const md = [
    "# What we claim, and how to check it", "",
    "Written from [`claims.json`](claims.json) by `scripts/claims.ts`. Run every check yourself, no key needed: `npm install && node scripts/claims.ts --check`.", "",
    ...(["Working product", "Innovation", "Market fit", "Code quality"] as const).flatMap((k) => [
      `## ${k}`, "", ...claims.filter((c) => c.criterion === k).flatMap((c) => [`**${c.claim}**`, ...(c.limit ? [`<br>${c.limit}`] : []), "", ...(c.checks.length ? c.checks.map((x) => `- ${command(x)}`) : ["- No automatic check: read the document"]), ...(c.see.length ? [`- See: ${c.see.map((s) => (s.startsWith("http") ? `<${s}>` : `[${s}](${s})`)).join(", ")}`] : []), ""]),
    ]),
    "## What we don't claim", "", ...not_claimed.map((x) => `- ${x}`), "",
  ].join("\n");
  writeFileSync(`${ROOT}CLAIMS.md`, md);
  const url = (s: string) => (s.startsWith("http") ? s : `${REPO}/blob/main/${s}`);
  const txt = [
    `# ${project.name}`, "", `> ${project.what}`, "", project.how, "",
    `This site is a web app: its pages are drawn by JavaScript. The same information, readable without it:`, "",
    "## Start here", ...project.links.map(([t, u, d]: string[]) => `- [${t}](${u}): ${d}`), "",
    "## Claims, each with its evidence", `Machine-readable, with a check for each: ${project.site}/claims.json`, "",
    ...claims.map((c) => `- (${c.criterion}) ${c.claim}${c.limit ? ` ${c.limit}` : ""} [${c.see.map(url).join(" , ")}]`), "",
    "## Not claimed", ...not_claimed.map((x) => `- ${x}`), "",
    "## API, no key", ...project.api.map((x: string) => `- ${x}`), "",
  ].join("\n");
  writeFileSync(`${ROOT}app/public/llms.txt`, txt);
  writeFileSync(`${ROOT}app/public/claims.json`, readFileSync(`${ROOT}claims.json`));
  console.log(`${claims.length} claims, ${claims.flatMap((c) => c.checks).length} checks written to CLAIMS.md, app/public/claims.json and app/public/llms.txt`);
}

const ours = (c: Check) => c.type === "json" && /\.(aiven|vercel)\.app$/.test(new URL(c.url).host);

/** Every claim, checked. Returns the number that failed. */
export async function checkAll(print = console.log): Promise<number> {
  let failed = 0, unchecked = 0, byHand = 0;
  for (const c of load().claims) {
    const results = await Promise.all(c.checks.map((x) => run(x).catch((e) => ({ ok: false, noAnswer: e instanceof NoAnswer && !ours(x), found: String(e?.message ?? e).slice(0, 160) }))));
    const ok = results.every((r) => r.ok);
    // someone else's server is down or limits us: say so, never "ok"; our own server down is a failure
    const unknown = !ok && results.every((r) => r.ok || ("noAnswer" in r && r.noAnswer));
    if (unknown) unchecked++;
    else if (!ok) failed++;
    // nothing a machine can check: a reader has to open the documents
    if (!c.checks.length) { byHand++; print(`read  ${c.claim}\n        ${c.see.join(", ")}`); continue; }
    print(`${ok ? "ok  " : unknown ? "????" : "FAIL"}  ${c.claim}`);
    for (const r of results) if (!r.ok) print(`        ${r.found}`);
  }
  if (byHand) print(`\n${byHand} claim(s) marked "read": no automatic check, the evidence is a document.`);
  if (unchecked) print(`\n${unchecked} claim(s) marked ????: a public server refused to answer. Try again later; for GitHub's limit, set GITHUB_TOKEN.`);
  return failed;
}

if (import.meta.main) {
  if (!process.argv.includes("--check")) publish();
  else {
    const failed = await checkAll();
    console.log(failed ? `\n${failed} claim(s) not verified` : "\nNo claim failed");
    process.exit(failed ? 1 : 0);
  }
}
