// Build and sign RFQ quotes. Fixed prices only: pricing belongs to the quoter.
// The maker's quote-signing key signs the domain-separated digest computed by
// the market contract itself (`quote_digest`, simulated, no fee).
import { Keypair } from "@stellar/stellar-sdk";
import { address, deployment, explorer, invoke, secret } from "./cli.mjs";
import { printAccountToAdd } from "./our-accounts.ts";

export const SIDE = { TakerBuys: 0, TakerSells: 1, TakerSellsLong: 2, TakerBuysBack: 3 };
export const KIND = { Call: 0, Put: 1 };
export const UNDERLYING = { XLM: 0, BTC: 1 };
export const toUnits = (x) => BigInt(Math.round(Number(x) * 1e7)).toString();

export function buildQuote({ instrument, side, size, premium, taker = null, ttl = 120, maker }) {
  const d = deployment();
  // the quote names the series' underlying and expiry (checked on chain)
  const firstLeg = Object.values(instrument)[0];
  const leg = Array.isArray(firstLeg) ? firstLeg[0] : firstLeg;
  const { result: series } = invoke("ombrelle-admin", d.market, "series", { id: leg }, { send: "no" });
  return {
    underlying: series.underlying,
    expiry: series.expiry,
    maker: maker ?? d.maker,
    instrument,
    side: SIDE[side] ?? side,
    size: toUnits(size),
    premium: toUnits(premium),
    valid_until: Math.floor(Date.now() / 1000) + ttl,
    nonce: Date.now() * 1000 + Math.floor(Math.random() * 1000),
    taker,
  };
}

export function signQuote(quote, signerId = "ombrelle-mm-signer") {
  const d = deployment();
  const { result: digest } = invoke("ombrelle-admin", d.market, "quote_digest", { quote }, { send: "no" });
  const kp = Keypair.fromSecret(secret(signerId));
  return { digest, signature: Buffer.from(kp.sign(Buffer.from(digest, "hex"))).toString("hex") };
}

/** Sign as the maker and fill as the taker. Returns { positionId, hash, url }. */
export function quoteAndFill({ takerId = "ombrelle-user1", signerId, ...q }) {
  const d = deployment();
  const taker = address(takerId);
  printAccountToAdd(taker, "quoteAndFill");
  const quote = buildQuote({ ...q, taker });
  const { signature } = signQuote(quote, signerId);
  const { result, hash } = invoke(takerId, d.market, "fill_rfq", { taker, quote, signature });
  return { positionId: result, hash, url: explorer(hash), quote };
}
