// Ombrelle RFQ quotes: ScVal encoding (mirrors contracts/market `Quote`) and
// the domain-separated digest the maker signs:
//   sha256("ombrelle.quote.v1" ‖ network_id ‖ XDR(market address) ‖ XDR(quote))
import { Address, hash, Keypair, nativeToScVal, TransactionBuilder, Operation, xdr, Account } from "@stellar/stellar-sdk";
import { PASSPHRASE, RPC_TIMEOUT_MS, RPC_URL } from "./chain.ts";

export const QUOTE_DOMAIN = "ombrelle.quote.v1";
// taker's side. 0/1 open a position; 2/3 trade option tokens on the secondary market:
// sell_long = a LONG holder sells it to the maker, buy_back = a SHORT holder pays the
// maker to take its SHORT (and gets its collateral share back)
export const SIDE = { buy: 0, sell: 1, sell_long: 2, buy_back: 3 } as const;
export type TakerSide = keyof typeof SIDE;
export const TAKER_SIDES = Object.keys(SIDE) as TakerSide[];
/** The taker pays the premium on buy and buy_back, receives it on sell and sell_long. */
export const takerPays = (s: TakerSide) => s === "buy" || s === "buy_back";
export const sideName = (n: number): TakerSide => TAKER_SIDES[n] ?? (() => { throw new Error(`unknown side ${n}`); })();
export type InstrumentType = "Put" | "CoveredCall" | "CallSpread" | "PutSpread";

export interface Quote {
  maker: string;
  instrument: { type: InstrumentType; legs: number[] };
  side: 0 | 1 | 2 | 3;
  size: bigint; // 7 dp underlying
  premium: bigint; // 7 dp USDC, total
  validUntil: number;
  nonce: bigint;
  taker: string | null;
  underlying: 0 | 1;
  expiry: number;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );

export function quoteToScVal(q: Quote): xdr.ScVal {
  return struct({
    maker: new Address(q.maker).toScVal(),
    instrument: xdr.ScVal.scvVec([sym(q.instrument.type), ...q.instrument.legs.map((l) => xdr.ScVal.scvU32(l))]),
    side: xdr.ScVal.scvU32(q.side),
    size: nativeToScVal(q.size, { type: "i128" }),
    premium: nativeToScVal(q.premium, { type: "i128" }),
    valid_until: nativeToScVal(BigInt(q.validUntil), { type: "u64" }),
    nonce: nativeToScVal(q.nonce, { type: "u64" }),
    taker: q.taker ? new Address(q.taker).toScVal() : xdr.ScVal.scvVoid(),
    underlying: xdr.ScVal.scvU32(q.underlying),
    expiry: nativeToScVal(BigInt(q.expiry), { type: "u64" }),
  });
}

export function quoteDigest(market: string, q: Quote, passphrase = PASSPHRASE): Buffer {
  return Buffer.from(hash(
    Buffer.concat([
      Buffer.from(QUOTE_DOMAIN),
      hash(Buffer.from(passphrase)),
      Buffer.from(new Address(market).toScVal().toXDR()),
      Buffer.from(quoteToScVal(q).toXDR()),
    ]),
  ));
}

export const signQuote = (market: string, q: Quote, signer: Keypair) => Buffer.from(signer.sign(quoteDigest(market, q)));

/** JSON form used by the quoter/agent HTTP APIs (amounts as 7-dp integer strings). */
export const quoteToJson = (q: Quote) => ({ ...q, size: q.size.toString(), premium: q.premium.toString(), nonce: q.nonce.toString() });
export const quoteFromJson = (j: any): Quote => ({ ...j, size: BigInt(j.size), premium: BigInt(j.premium), nonce: BigInt(j.nonce) });

/** fill_rfq(taker, quote, signature) arguments. */
export const fillArgs = (taker: string, q: Quote, signature: Buffer) => [new Address(taker).toScVal(), quoteToScVal(q), xdr.ScVal.scvBytes(signature)];

/** Read-only simulation with raw ScVal args; returns the return value. A simulation doesn't look at the sequence number,
 *  so it isn't read first: that was a second round trip for every read. The RPC is called directly: through the SDK's
 *  client each read costs twice the CPU, and our services have a tenth of a core (DECISIONS E27). */
export async function simulateRaw(contract: string, fn: string, args: xdr.ScVal[], source: string): Promise<xdr.ScVal> {
  const tx = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(60)
    .build();
  const r = await fetch(RPC_URL, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: { transaction: tx.toXDR() } }),
  });
  if (!r.ok) throw new Error(`${fn} simulation: RPC ${r.status}`);
  const { result, error }: any = await r.json();
  const why = error?.message ?? result?.error;
  if (why) throw new Error(`${fn} simulation failed: ${String(why).slice(0, 300)}`);
  const retval = result?.results?.[0]?.xdr;
  if (typeof retval !== "string") throw new Error(`${fn} simulation: no result`);
  return xdr.ScVal.fromXDR(retval, "base64");
}
