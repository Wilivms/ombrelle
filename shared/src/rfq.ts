// RFQ client for the reference quoter (quoter/, FastAPI): request a signed
// quote, check it locally (digest + maker signature + the request it answers),
// and build the fill_rfq invocation.
import { Address, Keypair, StrKey } from "@stellar/stellar-sdk";
import { fillArgs, quoteDigest, quoteFromJson, type InstrumentType, type Quote } from "./quote.ts";
import type { Invocation } from "./smartaccount.ts";

export const QUOTER_URL = process.env.QUOTER_URL ?? "http://localhost:8783";

export interface RfqRequest {
  instrument: { type: InstrumentType; legs: number[] };
  side: "buy" | "sell"; // taker's side
  size: string; // decimal, underlying units
  taker?: string | null;
}

export interface RfqResponse {
  quote: Quote;
  signature: Buffer;
  market: string;
  premium: string;
  unitPrice: string;
  pricing: Record<string, unknown>;
  degraded: boolean;
}

export class RfqRejected extends Error {
  readonly reason: string;
  readonly detail: string;
  constructor(reason: string, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export async function requestQuote(req: RfqRequest, url = QUOTER_URL): Promise<RfqResponse> {
  const r = await fetch(`${url}/rfq`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) });
  const j: any = await r.json();
  if (r.status === 422 && j.detail?.error) throw new RfqRejected(j.detail.error, j.detail.detail);
  if (!r.ok) throw new Error(`quoter ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return {
    quote: quoteFromJson(j.quote),
    signature: Buffer.from(j.signature, "hex"),
    market: j.market,
    premium: j.premium,
    unitPrice: j.unit_price,
    pricing: j.pricing,
    degraded: j.degraded,
  };
}

/** Throws unless the quote answers `req`, targets `market`, and is signed by `makerKey` (32-byte ed25519). */
export function verifyQuote(res: RfqResponse, req: RfqRequest, market: string, makerKey: Buffer, nowSecs = Date.now() / 1000) {
  const q = res.quote;
  const problems: string[] = [];
  if (res.market !== market) problems.push("market");
  if (q.instrument.type !== req.instrument.type || q.instrument.legs.join() !== req.instrument.legs.join()) problems.push("instrument");
  if (q.side !== (req.side === "buy" ? 0 : 1)) problems.push("side");
  if (q.size !== BigInt(Math.round(Number(req.size) * 1e7))) problems.push("size");
  if ((q.taker ?? null) !== (req.taker ?? null)) problems.push("taker");
  if (q.validUntil <= nowSecs) problems.push("expired");
  const pk = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(makerKey));
  if (!pk.verify(quoteDigest(market, q), res.signature)) problems.push("signature");
  if (problems.length) throw new Error(`quote check failed: ${problems.join(", ")}`);
}

export const fillInvocation = (market: string, taker: string, res: RfqResponse): Invocation => ({
  contract: market,
  fn: "fill_rfq",
  args: fillArgs(new Address(taker).toString(), res.quote, res.signature),
});
