// Price a testnet upgrade before paying it (Run E phase 3, DECISIONS E12):
// simulated upload fee of each WASM, and the rent per day of each new code
// entry, measured from an ExtendFootprintTTL simulation on the code entry the
// new one replaces (rent is linear in size and ledgers, so it is scaled by size).
//
//   node scripts/upgrade-cost.ts [--keep-until 2027-02-05]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Account, Operation, rpc, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, loadEnv, PASSPHRASE, ROOT, RPC_URL, signer } from "../shared/src/chain.ts";

loadEnv();
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const keepUntil = Date.parse(arg("--keep-until") ?? "2027-02-05T00:00:00Z") / 1000;
const d: any = loadDeployment();
const server = new rpc.Server(RPC_URL);
const src = signer(arg("--source") ?? "ombrelle-admin").publicKey();
const acc = await server.getAccount(src);
const XLM = (stroops: number | string) => Number(stroops) / 1e7;

async function sim(op: xdr.Operation, data?: xdr.SorobanTransactionData) {
  const b = new TransactionBuilder(new Account(src, acc.sequenceNumber()), { fee: "100", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(60);
  if (data) b.setSorobanData(data);
  const r = await server.simulateTransaction(b.build());
  if (rpc.Api.isSimulationError(r)) throw new Error(r.error);
  return XLM((r as any).minResourceFee);
}
const codeKey = (hex: string) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hex, "hex") }));
const latest = (await server.getLatestLedger()).sequence;
const ledgersToKeep = Math.ceil((keepUntil - Date.now() / 1000) / 5);

async function ratePerByteDay(hex: string, size: number) {
  const e = (await server.getLedgerEntries(codeKey(hex))).entries[0];
  const left = (e.liveUntilLedgerSeq ?? latest) - latest;
  const extra = 17_280 * 5; // +5 days past what it has
  const fee = await sim(Operation.extendFootprintTtl({ extendTo: left + extra }), new SorobanDataBuilder().setReadOnly([codeKey(hex)]).build());
  return fee / 5 / size;
}

const wasms = [
  { name: "market", file: "target/wasm32v1-none/release/market.wasm", like: d.market_wasm ?? "679a0a490ad55ac49c1faaf1613738ff27a254bc267975c0995d8c4d38fa3d62", likeSize: 0 },
  { name: "oracle_guard", file: "target/wasm32v1-none/release/oracle_guard.wasm", like: d.oracle_guard_wasm ?? "b51d661769edf0b707586f93b4bb0b49ec54f01305b224e792b6129640d404bc", likeSize: 0 },
  { name: "option_token", file: "contracts/option_token/target/wasm32v1-none/release/option_token.wasm", like: "679a0a490ad55ac49c1faaf1613738ff27a254bc267975c0995d8c4d38fa3d62", likeSize: 0 },
];
let total = 0;
const rows = [];
for (const w of wasms) {
  const bytes = readFileSync(join(ROOT, w.file));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const exists = (await server.getLedgerEntries(codeKey(hash))).entries.length > 0;
  const upload = exists ? 0 : await sim(Operation.uploadContractWasm({ wasm: bytes }));
  // the size of the entry this one is priced against: market code for all three
  const likeBytes = execFileSync("stellar", ["contract", "fetch", "--network", "testnet", "--wasm-hash", w.like], { maxBuffer: 1 << 24 }).length;
  const perDay = (await ratePerByteDay(w.like, likeBytes)) * bytes.length;
  const days = (ledgersToKeep - 120_960) / 17_280; // a new upload already has 7 days
  const extend = exists ? 0 : perDay * days;
  rows.push({ name: w.name, hash, bytes: bytes.length, uploaded: exists, upload_xlm: +upload.toFixed(2), rent_per_day_xlm: +perDay.toFixed(2), extend_days: +days.toFixed(1), extend_xlm: +extend.toFixed(2) });
  total += upload + extend;
}
console.log(JSON.stringify({ at: new Date().toISOString(), keep_until: new Date(keepUntil * 1000).toISOString(), rows, total_xlm: +total.toFixed(2) }, null, 1));
