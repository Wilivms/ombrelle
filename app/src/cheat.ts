/**
 * "Try to cheat it": calls a cheat would make, run against the live testnet contracts as simulations. The contracts give the
 * verdict, nothing here does; nothing is signed, sent or paid.
 */
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { ApiError, post } from "./api.ts";
import { CONTRACTS, DEMO_ACCOUNT } from "./config.ts";
import { INSTRUMENT, type Series } from "./options.ts";
import { address, read, readRaw, SimulationError, u32, u64 } from "./wallet/chain.ts";

export interface Verdict {
  ok: boolean;
  /** what the contract answered, word for word */
  answer: string;
  /** the contract that answered */
  contract: string;
  /** numbers for the sentence shown with it */
  facts: Record<string, number>;
}
export type Trick = "honest" | "price" | "old" | "early" | "agent";

const SIZE = 1000;
/** Rule 1 of the demo account is the agent's: market calls only, inside the limits its owner signed. */
const AGENT_RULE = 1;

const { ScVal } = xdr;
const struct = (fields: Record<string, xdr.ScVal>) =>
  ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: ScVal.scvSymbol(k), val: fields[k] })),
  );
const whole = (v: string | bigint, type: "i128" | "u64") => nativeToScVal(BigInt(v), { type });
/** The contract's `Quote` (contracts/common), from the quote a maker signed. */
const quoteArg = (q: any) =>
  struct({
    maker: address(q.maker),
    instrument: ScVal.scvVec([ScVal.scvSymbol(q.instrument.type), ...q.instrument.legs.map(u32)]),
    side: u32(q.side),
    size: whole(q.size, "i128"),
    premium: whole(q.premium, "i128"),
    valid_until: u64(q.validUntil),
    nonce: whole(q.nonce, "u64"),
    taker: q.taker ? address(q.taker) : ScVal.scvVoid(),
    underlying: u32(q.underlying),
    expiry: u64(q.expiry),
  });
const bytes = (hex: string) => ScVal.scvBytes(Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)));

/** One real quote, signed by a maker a moment ago for the demo account. */
async function freshQuote(series: Series) {
  const res = await post("/api/rfq", {
    instrument: { type: INSTRUMENT.protect, legs: [series.id] },
    side: "buy",
    size: String(SIZE),
    taker: DEMO_ACCOUNT,
  });
  if (!res.winner) throw new ApiError(503, { detail: "No maker is quoting right now. Try again in a moment." });
  return res.winner as { quote: any; signature: string };
}
const fill = (quote: any, signature: string) => [address(DEMO_ACCOUNT), quoteArg(quote), bytes(signature)];

/** The contract's answer, whatever it is. A network failure isn't one: it throws. */
async function ask(contract: string, fn: string, args: xdr.ScVal[], facts: Verdict["facts"]): Promise<Verdict> {
  try {
    const value = await read(contract, fn, args);
    return { ok: true, answer: "", contract, facts: typeof value === "bigint" ? { ...facts, position: Number(value) } : facts };
  } catch (e) {
    if (e instanceof SimulationError) return { ok: false, answer: contractAnswer(contract, e.message), contract, facts };
    throw e;
  }
}

export async function attempt(trick: Trick, series: Series): Promise<Verdict> {
  if (trick === "early") return ask(CONTRACTS.oracleGuard, "finalize", [u32(0), u64(series.expiry)], {});

  const { quote, signature } = await freshQuote(series);
  const price = Number(quote.premium) / 1e7;
  const facts = { price, half: price / 2 };
  if (trick === "honest") return ask(CONTRACTS.market, "fill_rfq", fill(quote, signature), facts);
  if (trick === "price")
    return ask(CONTRACTS.market, "fill_rfq", fill({ ...quote, premium: BigInt(quote.premium) / 2n }, signature), facts);
  if (trick === "old")
    return ask(CONTRACTS.market, "fill_rfq", fill({ ...quote, validUntil: quote.validUntil - 3600 }, signature), facts);

  // the agent's key asks for far more than its owner allowed: the policy contract on the account decides
  const [rule, state] = await Promise.all([
    readRaw(DEMO_ACCOUNT, "get_context_rule", [u32(AGENT_RULE)]),
    read(CONTRACTS.marketLimits, "state", [address(DEMO_ACCOUNT), u32(AGENT_RULE)]),
  ]);
  const xlm = state.limits.assets.find((a: any) => a.underlying === 0);
  const limit = Number(xlm.max_size_per_fill) / 1e7;
  const tried = limit * 100;
  const call = struct({
    contract: address(CONTRACTS.market),
    fn_name: ScVal.scvSymbol("fill_rfq"),
    args: ScVal.scvVec(fill({ ...quote, size: BigInt(xlm.max_size_per_fill) * 100n }, signature)),
  });
  return ask(
    CONTRACTS.marketLimits,
    "enforce",
    [ScVal.scvVec([ScVal.scvSymbol("Contract"), call]), field(rule, "signers"), rule, address(DEMO_ACCOUNT)],
    { limit, tried },
  );
}

function field(map: xdr.ScVal, key: string): xdr.ScVal {
  const inner = (map as any).map;
  const entries: any[] = inner?.value ?? inner ?? [];
  const entry = entries.find((e) => scValToNative(e.key) === key);
  if (!entry) throw new Error(`no ${key} in the account's rule`);
  return entry.val;
}

/** Names of the errors these calls can meet, from the contracts' source. */
const ERRORS: Record<string, Record<number, string>> = {
  [CONTRACTS.market]: { 1: "Paused", 8: "QuoteExpired", 9: "QuoteTtlTooLong", 10: "WrongTaker", 12: "NonceUsed", 14: "CapExceeded", 15: "InsufficientMakerBalance" }, // prettier-ignore
  [CONTRACTS.oracleGuard]: { 3: "AlreadyFinalized", 4: "NotExpired", 5: "FixingUnavailable" },
  [CONTRACTS.marketLimits]: { 9: "TradeNotAllowed", 11: "SizePerFillExceeded", 12: "SizePerPeriodExceeded", 13: "PremiumPerFillExceeded", 14: "PremiumPerPeriodExceeded", 15: "ExpiryTooLate" }, // prettier-ignore
};
export function contractAnswer(contract: string, error: string): string {
  const said = error.match(/Error\((\w+), #?(\w+)\)/);
  if (!said) return error.split("\n")[0].slice(0, 120);
  const name = said[1] === "Contract" ? ERRORS[contract]?.[Number(said[2])] : "";
  return name ? `${name}, error ${said[2]}` : said[0];
}
