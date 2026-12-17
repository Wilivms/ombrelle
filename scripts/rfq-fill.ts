// Model-priced RFQ round trip on testnet: ask the reference quoter for a
// signed quote, check it, and fill it with fill_rfq as a classic account.
//
//   node scripts/rfq-fill.ts <Put|CoveredCall|CallSpread|PutSpread> <legs,comma> <buy|sell> <size> [taker-identity]
//   e.g. node scripts/rfq-fill.ts Put 25 buy 500
//        node scripts/rfq-fill.ts CallSpread 19,20 buy 1000
//
// Replaces the session-2 fixed-price script (scripts/quote.mjs).
import { Address, scValToNative } from "@stellar/stellar-sdk";
import { loadDeployment, signer, txUrl } from "../shared/src/chain.ts";
import { fillInvocation, requestQuote, verifyQuote, type RfqRequest } from "../shared/src/rfq.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { submitDirect } from "../shared/src/smartaccount.ts";
import type { InstrumentType } from "../shared/src/quote.ts";

const [type, legs, side, size, takerId = "ombrelle-user1"] = process.argv.slice(2);
if (!size) {
  console.error("usage: node scripts/rfq-fill.ts <type> <legs> <buy|sell> <size> [taker-identity]");
  process.exit(1);
}
const d = loadDeployment();
const taker = signer(takerId);
const req: RfqRequest = { instrument: { type: type as InstrumentType, legs: legs.split(",").map(Number) }, side: side as "buy" | "sell", size, taker: taker.publicKey() };

const res = await requestQuote(req);
const makerKey = await simulateRaw(d.market, "maker_key", [new Address(d.maker).toScVal()], d.admin);
verifyQuote(res, req, d.market, Buffer.from(scValToNative(makerKey)));
console.log(JSON.stringify({ quoted: { premium: res.premium, unit: res.unitPrice, pricing: res.pricing, degraded: res.degraded } }, null, 1));

const sent = await submitDirect(fillInvocation(d.market, taker.publicKey(), res), [], taker);
console.log(JSON.stringify({ status: sent.status, tx: sent.hash, url: txUrl(sent.hash) }));
if (sent.status !== "SUCCESS") process.exit(1);

