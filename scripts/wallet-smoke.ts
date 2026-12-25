// Classic-wallet onboarding, end to end, through the public gateway: what a
// judge does with Freighter / xBull / Albedo / Lobstr, with a fresh random
// key standing in for the wallet (it signs exactly what the wallet would).
//
//   1. POST /api/faucet               → 20 XLM creates the account; USDC needs a trustline
//   2. sign the returned changeTrust  → POST /api/tx/submit
//   3. POST /api/faucet again         → 100 USDC
//   4. POST /api/rfq (a put on the next XLM expiry) → POST /api/fill/prepare → POST /api/tx/prepare
//      → sign the envelope → POST /api/tx/submit: fill_rfq with the G... account as taker and tx source
//
//   node scripts/wallet-smoke.ts [--base https://merry-measured-bulldog.eur-1.aiven.app] [--size 10] [--maker <maker id or prefix>]
//   --maker fills that maker's quote from the same RFQ instead of the winner (e.g. --maker open- for a self-registered maker)
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { printAccountToAdd } from "./lib/our-accounts.ts";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const BASE = arg("--base", process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/$/, "");
const SIZE = Number(arg("--size", "10"));
const MAKER = arg("--maker", "");
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

async function call(path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "user-agent": "ombrelle-wallet-smoke" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} → ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
const sign = (b64: string, kp: Keypair) => {
  const tx = TransactionBuilder.fromXDR(b64, Networks.TESTNET);
  tx.sign(kp);
  return tx.toXDR();
};

const wallet = Keypair.random();
console.log(`wallet ${wallet.publicKey()} (throwaway key, testnet)`);
printAccountToAdd(wallet.publicKey(), "wallet-smoke");

const f1 = await call("/api/faucet", { address: wallet.publicKey() });
console.log(`faucet: ${f1.xlm.amount} XLM ${EXPLORER}${f1.xlm.tx}`);
if (!f1.usdc.tx) {
  if (!f1.usdc.trustline?.xdr) throw new Error("no USDC and no trustline transaction");
  const t = await call("/api/tx/submit", { xdr: sign(f1.usdc.trustline.xdr, wallet) });
  console.log(`trustline (${t.kind}, ${t.status}) ${EXPLORER}${t.hash}`);
  const f2 = await call("/api/faucet", { address: wallet.publicKey() });
  if (!f2.usdc.tx) throw new Error(`faucet did not send USDC: ${JSON.stringify(f2.usdc)}`);
  console.log(`faucet: ${f2.usdc.amount} USDC ${EXPLORER}${f2.usdc.tx}`);
}

// the next XLM expiry's put closest to 5 % out of the money
const { expiries } = await call("/api/indexer/expiries");
const next = expiries.find((e: any) => e.asset === "XLM" && e.expiry - Date.now() / 1000 > 3 * 3600);
const { series } = await call(`/api/indexer/series?asset=XLM&expiry=${next.expiry}`);
const spot = Number((await call("/api/makers/reference/book")).assets?.XLM?.spot ?? 0.115);
const puts = series.filter((s: any) => String(s.kind).toLowerCase() === "put");
const target = spot * 0.95;
const put = puts.sort((a: any, b: any) => Math.abs(Number(a.strike) - target) - Math.abs(Number(b.strike) - target))[0];
if (!put) throw new Error(`no put listed for ${next.expiry_iso}`);
console.log(`RFQ: buy ${SIZE} XLM put ${put.strike} expiring ${next.expiry_iso} (series ${put.id})`);
const rfq = await call("/api/rfq", { instrument: { type: "Put", legs: [put.id] }, side: "buy", size: SIZE, taker: wallet.publicKey() });
if (!rfq.winner) throw new Error(`no quote: ${JSON.stringify(rfq.dropped)}`);
console.log(`  ${rfq.why}`);
const chosen = MAKER ? rfq.quotes.find((q: any) => String(q.maker_id).startsWith(MAKER)) : rfq.winner;
if (!chosen) throw new Error(`no valid quote from maker ${MAKER}: ${JSON.stringify(rfq.dropped)}`);
if (MAKER) console.log(`  filling ${chosen.maker} (${chosen.maker_id}) at ${chosen.premium} USDC`);
const fill = await call("/api/fill/prepare", { taker: wallet.publicKey(), quote: chosen.quote, signature: chosen.signature });
const prepared = await call("/api/tx/prepare", { source: wallet.publicKey(), func: fill.func });
const done = await call("/api/tx/submit", { xdr: sign(prepared.xdr, wallet) });
if (done.status !== "SUCCESS") throw new Error(`fill ${done.status} ${done.hash}`);
console.log(`filled from a classic wallet (${done.kind}, ${prepared.sponsored_fee_xlm?.toFixed(1)} XLM fee paid by the gateway) ${EXPLORER}${done.hash}`);
console.log(JSON.stringify({ wallet: wallet.publicKey(), faucet_xlm_tx: f1.xlm.tx, fill_tx: done.hash, series: put.id, maker: chosen.maker, maker_id: chosen.maker_id, maker_address: chosen.address, premium: chosen.premium }));
