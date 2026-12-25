// Multi-maker RFQ round trip on testnet: fan the request out to every maker in
// deployments/makers.json (keys verified on chain), check each signed quote,
// and fill the best one with fill_rfq as a classic account.
//
//   node scripts/rfq-fill.ts <Put|CoveredCall|CallSpread|PutSpread> <legs,comma> <buy|sell> <size> [taker-identity]
//   e.g. node scripts/rfq-fill.ts Put 25 buy 500
//        node scripts/rfq-fill.ts CallSpread 19,20 buy 1000
//   ONLY=mistral node scripts/rfq-fill.ts ...   ask one maker only
import { loadDeployment, signer, txUrl } from "../shared/src/chain.ts";
import { liveAggregator } from "../shared/src/makers.ts";
import { fillInvocation, type RfqRequest } from "../shared/src/rfq.ts";
import { submitDirect } from "../shared/src/smartaccount.ts";
import type { InstrumentType } from "../shared/src/quote.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";

const [type, legs, side, size, takerId = "ombrelle-user1"] = process.argv.slice(2);
if (!size) {
  console.error("usage: node scripts/rfq-fill.ts <type> <legs> <buy|sell> <size> [taker-identity]");
  process.exit(1);
}
const d = loadDeployment();
const taker = signer(takerId);
printAccountToAdd(taker.publicKey(), "rfq-fill");
const req: RfqRequest = { instrument: { type: type as InstrumentType, legs: legs.split(",").map(Number) }, side: side as "buy" | "sell", size, taker: taker.publicKey() };

const agg = liveAggregator(d.market, d.admin);
const reg = await agg.registry();
if (process.env.ONLY) reg.makers.splice(0, reg.makers.length, ...reg.makers.filter((m) => m.id === process.env.ONLY).map((m) => ({ ...m, enabled: true })));
const r = await agg.request(req);
console.log(JSON.stringify({
  makers: reg.makers.map((m) => m.id), unverified: reg.unverified,
  quotes: r.quotes.map((q) => ({ maker: q.makerName, premium: q.premium, unit: q.unitPrice, latency_ms: q.latencyMs, degraded: q.degraded })),
  dropped: r.dropped, why: r.why,
}, null, 1));
if (!r.winner) process.exit(2);

const sent = await submitDirect(fillInvocation(d.market, taker.publicKey(), r.winner), [], taker);
console.log(JSON.stringify({ winner: r.winner.makerName, status: sent.status, tx: sent.hash, url: txUrl(sent.hash) }));
if (sent.status !== "SUCCESS") process.exit(1);
