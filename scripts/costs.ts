// What each operation costs, read from real testnet transactions: CPU, ledger entries, bytes, size and fee, against the
// limits per transaction of testnet and mainnet. Writes docs/costs.md. Nothing is sent.
//
//   node scripts/costs.ts        (the public RPC keeps about 7 days: run it while recent trades exist)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadDeployment, ROOT, RPC_URL, txUrl } from "../shared/src/chain.ts";

const INDEXER = process.env.INDEXER_URL ?? "https://epic-great-mackerel.eur-1.aiven.app";
const MAINNET = process.env.MAINNET_RPC_URL ?? "https://rpc.lightsail.network";
const get = async (p: string) => (await fetch(INDEXER + p)).json() as any;
async function call(url: string, method: string, params: object) {
  const r: any = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, xdrFormat: "json" } }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

/** The network's own settings, not a page that may be out of date. */
async function limits(url: string) {
  // LedgerKey::ConfigSetting (8) with its id: compute 1, ledger cost 2, bandwidth 5
  const keys = [1, 2, 5].map((id) => Buffer.from([0, 0, 0, 8, 0, 0, 0, id]).toString("base64"));
  const { entries } = await call(url, "getLedgerEntries", { keys });
  const all = Object.assign({}, ...entries.map((e: any) => Object.values(e.dataJson.config_setting)[0]));
  return { cpu: Number(all.tx_max_instructions), writes: Number(all.tx_max_write_ledger_entries), writeBytes: Number(all.tx_max_write_bytes), size: Number(all.tx_max_size_bytes) };
}

const [positions, settlements, exits, redemptions] = await Promise.all(["/positions?limit=200", "/settlements?limit=6", "/exits?limit=30", "/redemptions?limit=60"].map(get));
const hashes = new Set<string>([
  ...positions.positions.flatMap((p: any) => [p.open_tx, p.claim_tx]), ...settlements.settlements.map((s: any) => s.market_tx),
  ...exits.early_exits.map((e: any) => e.tx_hash), ...redemptions.redemptions.map((r: any) => r.tx_hash),
].filter(Boolean));

interface Cost { cpu: number; writes: number; writeBytes: number; size: number; fee: number; at: number; hash: string }
const market = loadDeployment().market;
const SPIKE_END = Date.UTC(2026, 11, 24) / 1000; // testnet rent was up to a thousand times higher from 22 to 23 December
const KIND: Record<string, string> = { Put: "a put", CoveredCall: "a covered call", CallSpread: "a call spread", PutSpread: "a put spread" };
const by = new Map<string, Cost[]>();
for (const hash of hashes) {
  const t = await call(RPC_URL, "getTransaction", { hash });
  if (t.status !== "SUCCESS") continue; // older than the RPC's window
  const inner = (t.envelopeJson.tx_fee_bump?.tx.inner_tx ?? t.envelopeJson).tx.tx;
  const f = inner.operations[0]?.body?.invoke_host_function?.host_function?.invoke_contract;
  if (!f) continue;
  // a relayed passkey trade is a call to the market too; anything else (a token redemption) is named by its function
  let name = f.contract_address === market ? f.function_name : `token ${f.function_name}`;
  if (name === "fill_rfq") {
    const quote = f.args.find((a: any) => a.map).map as any[];
    const value = (k: string) => quote.find((e) => e.key.symbol === k).val;
    const side = value("side").u32;
    name = `${["Buy", "Sell", "Sell back", "Buy back"][side]} ${KIND[value("instrument").vec[0].symbol]}`;
    const [auth] = inner.operations[0].body.invoke_host_function.auth;
    if (auth.credentials !== "source_account") name += ", passkey account or agent"; // a smart account's contract checks it
  }
  const data = inner.ext.v1, r = data.resources;
  const cost = { cpu: r.instructions, writes: r.footprint.read_write.length, writeBytes: r.write_bytes, size: 0, fee: Number(t.resultJson.fee_charged) / 1e7, at: t.createdAt ? Number(t.createdAt) : 0, hash };
  by.set(name, [...(by.get(name) ?? []), cost]);
}
const [testnet, mainnet] = await Promise.all([limits(RPC_URL), limits(MAINNET)]);
const top = (c: Cost[], k: "cpu" | "writes" | "writeBytes") => c.reduce((a, b) => (b[k] > a[k] ? b : a));
const median = (v: number[]) => v.sort((a, b) => a - b)[Math.floor((v.length - 1) / 2)];
const LABEL: Record<string, string> = { claim: "Collect a payout", settle_expiry: "Settle an expiry (three or four oracles)", "token redeem_for": "Pay a holder of option tokens, after expiry", "token redeem_long": "Collect with option tokens", "token redeem_pair": "Burn both sides, take the collateral back", redeem_for: "Pay a holder of option tokens, after expiry", redeem_long: "Collect with option tokens", redeem_pair: "Burn both sides, take the collateral back" };
const rows = [...by].map(([name, c]) => ({ name: LABEL[name] ?? name, n: c.length, max: top(c, "cpu"), writes: top(c, "writes").writes, bytes: top(c, "writeBytes").writeBytes, fees: c.filter((x) => x.at > SPIKE_END).map((x) => x.fee) })).sort((a, b) => b.max.cpu - a.max.cpu);
const heaviest = rows[0], pct = (v: number, of: number) => `${((v / of) * 100).toFixed(1)} %`;
const same = JSON.stringify(testnet) === JSON.stringify(mainnet);
if (!same) console.warn("testnet and mainnet limits differ", testnet, mainnet);
const m = (v: number) => (v / 1e6).toFixed(1);
writeFileSync(join(ROOT, "docs/costs.md"), `# What each operation costs

Read on ${new Date().toISOString().slice(0, 10)} from ${rows.reduce((s, r) => s + r.n, 0)} real transactions of the last 7 days on testnet, by \`node scripts/costs.ts\`. For each operation, the heaviest one seen.

**The heaviest uses ${pct(heaviest.max.cpu, mainnet.cpu)} of the CPU a mainnet transaction may use** (${m(heaviest.max.cpu)} of ${m(mainnet.cpu)} million instructions), ${pct(Math.max(...rows.map((r) => r.writes)), mainnet.writes)} of the entries it may write, and ${pct(Math.max(...rows.map((r) => r.bytes)), mainnet.writeBytes)} of the bytes. Limits are read from the network's own settings${same ? "; testnet's are the same" : ""}.

| Operation | Seen | CPU, million instructions | Of the limit | Entries written | Bytes written | Median fee, XLM |
|---|---:|---:|---:|---:|---:|---:|
${rows.map((r) => `| ${r.name} | ${r.n} | [${m(r.max.cpu)}](${txUrl(r.max.hash)}) | ${pct(r.max.cpu, mainnet.cpu)} | ${r.writes} | ${r.bytes.toLocaleString("en-US")} | ${r.fees.length ? median(r.fees).toFixed(3) : "–"} |`).join("\n")}

- **A trade does all of this in one transaction:** checks the maker's ed25519 signature, the quote's expiry and nonce, and the caps; moves the premium; locks the collateral; mints two option tokens per series.
- **A passkey account costs about 6 million more:** its contract checks the P-256 signature, and the agent's limits when the agent trades.
- **Fees** leave out the days before 24 December 2026, when testnet's storage rent rose about a thousandfold for everyone: the same trade then cost 200 to 900 XLM. Users paid 0 even then, the gateway paid. Most of the fee is that rent, so these amounts say little about mainnet, whose rent price is its own.
`);
console.log(`${rows.length} operations; heaviest ${heaviest.name}: ${m(heaviest.max.cpu)}M of ${m(mainnet.cpu)}M`);
