// Decode Ombrelle contract events (market + oracle_guard) into plain records.
// Event layout (soroban `#[contractevent]`): topics = [name, ...#[topic] fields],
// data = map of the remaining fields.
import { scValToNative, type xdr } from "@stellar/stellar-sdk";

export interface RawEvent {
  id: string; // RPC event id, globally unique and ordered
  ledger: number;
  closedAt: string; // ISO
  txHash: string;
  contractId: string;
  topics: xdr.ScVal[];
  value: xdr.ScVal;
}

export type Instrument = { type: "Put" | "CoveredCall"; legs: [number] } | { type: "CallSpread" | "PutSpread"; legs: [number, number] };

export type OmbrelleEvent =
  | { kind: "series"; id: number; underlying: number; optionKind: number; strike: bigint; expiry: number; test: boolean }
  | {
      kind: "fill";
      positionId: bigint;
      maker: string;
      taker: string;
      instrument: Instrument;
      side: number;
      size: bigint;
      premium: bigint;
      collateralToken: string;
      collateral: bigint;
      nonce: bigint;
    }
  | { kind: "settle"; underlying: number; expiry: number; price: bigint; rule: number }
  | { kind: "claim"; positionId: bigint; holder: string; holderPayout: bigint; writer: string; writerPayout: bigint; token: string }
  | { kind: "muxed_payout"; positionId: bigint; owner: string; muxedId: bigint | null; amount: bigint; token: string }
  | { kind: "maker_funds"; maker: string; token: string; delta: bigint; balance: bigint }
  | { kind: "maker"; maker: string; pubkey: string; active: boolean }
  | { kind: "fixing"; underlying: number; expiry: number; source: number; price: bigint; ts: number }
  | { kind: "settled"; underlying: number; expiry: number; price: bigint; rule: number; used: SourceValue[]; rejected: SourceValue[] };

export interface SourceValue {
  source: number;
  price: bigint;
  ts: number;
}

const big = (v: unknown) => BigInt(v as any);
const num = (v: unknown) => Number(v as any);
const sv = (xs: any[]): SourceValue[] => (xs ?? []).map((x) => ({ source: num(x.source), price: big(x.price), ts: num(x.ts) }));

function instrument(v: any): Instrument {
  // scValToNative turns an enum tuple variant into [tag, ...values]
  const [tag, ...legs] = v as [string, ...number[]];
  if (tag === "Put" || tag === "CoveredCall") return { type: tag, legs: [num(legs[0])] };
  if (tag === "CallSpread" || tag === "PutSpread") return { type: tag, legs: [num(legs[0]), num(legs[1])] };
  throw new Error(`unknown instrument ${JSON.stringify(v)}`);
}

/** Returns null for events that are not ours (unknown name). */
export function decode(ev: RawEvent): OmbrelleEvent | null {
  const t = ev.topics.map((x) => scValToNative(x));
  const d: any = scValToNative(ev.value) ?? {};
  switch (t[0]) {
    case "series":
      return { kind: "series", id: num(t[1]), underlying: num(d.underlying), optionKind: num(d.kind), strike: big(d.strike), expiry: num(d.expiry), test: !!d.test };
    case "fill":
      return {
        kind: "fill",
        positionId: big(t[1]),
        maker: String(t[2]),
        taker: String(t[3]),
        instrument: instrument(d.instrument),
        side: num(d.side),
        size: big(d.size),
        premium: big(d.premium),
        collateralToken: String(d.collateral_token),
        collateral: big(d.collateral),
        nonce: big(d.nonce),
      };
    case "settle":
      return { kind: "settle", underlying: num(t[1]), expiry: num(t[2]), price: big(d.price), rule: num(d.rule) };
    case "claim":
      return {
        kind: "claim",
        positionId: big(t[1]),
        holder: String(d.holder),
        holderPayout: big(d.holder_payout),
        writer: String(d.writer),
        writerPayout: big(d.writer_payout),
        token: String(d.token),
      };
    case "muxed_payout":
      // claim_to (CAP-84): the owner's payout sent to its own muxed address W.../M... (id null = plain address)
      return {
        kind: "muxed_payout",
        positionId: big(t[1]),
        owner: String(t[2]),
        muxedId: d.muxed_id === null || d.muxed_id === undefined ? null : big(d.muxed_id),
        amount: big(d.amount),
        token: String(d.token),
      };
    case "maker_funds":
      return { kind: "maker_funds", maker: String(t[1]), token: String(d.token), delta: big(d.delta), balance: big(d.balance) };
    case "maker":
      return { kind: "maker", maker: String(t[1]), pubkey: Buffer.from(d.pubkey).toString("hex"), active: !!d.active };
    case "fixing":
      return { kind: "fixing", underlying: num(t[1]), expiry: num(t[2]), source: num(d.source), price: big(d.price), ts: num(d.ts) };
    case "settled":
      return { kind: "settled", underlying: num(t[1]), expiry: num(t[2]), price: big(d.price), rule: num(d.rule), used: sv(d.used), rejected: sv(d.rejected) };
    default:
      return null;
  }
}
