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
  | { kind: "maker_joined"; maker: string; pubkey: string; rfqUrl: string }
  | { kind: "maker_left"; maker: string; banned: boolean }
  | { kind: "fixing"; underlying: number; expiry: number; source: number; price: bigint; ts: number }
  | { kind: "settled"; underlying: number; expiry: number; price: bigint; rule: number; used: SourceValue[]; rejected: SourceValue[] }
  | { kind: "settled_late"; underlying: number; expiry: number; price: bigint; priceFrom: number }
  // option tokens (market)
  | { kind: "tokens"; instrument: Instrument; long: string; short: string; underlying: number; expiry: number }
  | { kind: "tokenized"; positionId: bigint; instrument: Instrument; holder: string; writer: string; size: bigint; collateral: bigint; migrated: boolean }
  | { kind: "exit"; maker: string; taker: string; instrument: Instrument; side: number; size: bigint; premium: bigint; collateral: bigint; nonce: bigint }
  | { kind: "redeem"; holder: string; instrument: Instrument; leg: number; amount: bigint; payout: bigint; token: string; muxedId: bigint | null; toVault: boolean }
  // option token contracts (OZ SEP-41): mint (from null), burn (to null), transfer
  | { kind: "token_move"; from: string | null; to: string | null; amount: bigint; muxedId: bigint | null };

/** Stable key of an instrument: `Put:12`, `CallSpread:3:4`. */
export const instrumentKey = (i: Instrument) => `${i.type}:${i.legs.join(":")}`;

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
    case "maker_joined":
      // open registration (join_as_maker): the URL is the maker's own, untrusted (only ever fetched through safeFetch)
      return { kind: "maker_joined", maker: String(t[1]), pubkey: Buffer.from(d.pubkey).toString("hex"), rfqUrl: String(d.rfq_url) };
    case "maker_left":
      return { kind: "maker_left", maker: String(t[1]), banned: !!d.banned };
    case "fixing":
      return { kind: "fixing", underlying: num(t[1]), expiry: num(t[2]), source: num(d.source), price: big(d.price), ts: num(d.ts) };
    case "settled":
      return { kind: "settled", underlying: num(t[1]), expiry: num(t[2]), price: big(d.price), rule: num(d.rule), used: sv(d.used), rejected: sv(d.rejected) };
    case "settled_late":
      // the late rule (DECISIONS E23), in the same tx as "settled" and before it
      return { kind: "settled_late", underlying: num(t[1]), expiry: num(t[2]), price: big(d.price), priceFrom: num(d.price_from) };
    case "tokens":
      return { kind: "tokens", instrument: instrument(d.instrument), long: String(d.long), short: String(d.short), underlying: num(d.underlying), expiry: num(d.expiry) };
    case "tokenized":
      return {
        kind: "tokenized", positionId: big(t[1]), instrument: instrument(d.instrument), holder: String(d.holder), writer: String(d.writer),
        size: big(d.size), collateral: big(d.collateral), migrated: !!d.migrated,
      };
    case "exit":
      return {
        kind: "exit", maker: String(t[1]), taker: String(t[2]), instrument: instrument(d.instrument), side: num(d.side),
        size: big(d.size), premium: big(d.premium), collateral: big(d.collateral), nonce: big(d.nonce),
      };
    case "redeem":
      return {
        kind: "redeem", holder: String(t[1]), instrument: instrument(d.instrument), leg: num(d.leg), amount: big(d.amount), payout: big(d.payout),
        token: String(d.token), muxedId: d.muxed_id === null || d.muxed_id === undefined ? null : big(d.muxed_id), toVault: !!d.to_vault,
      };
    // OZ token events: data is the amount, or {to_muxed_id, amount} for a muxed transfer
    case "transfer":
    case "mint":
    case "burn": {
      const amount = typeof d === "object" && d !== null && "amount" in d ? big(d.amount) : big(d);
      const muxedId = typeof d === "object" && d !== null && d.to_muxed_id !== undefined && d.to_muxed_id !== null ? big(d.to_muxed_id) : null;
      if (t[0] === "mint") return { kind: "token_move", from: null, to: String(t[1]), amount, muxedId: null };
      if (t[0] === "burn") return { kind: "token_move", from: String(t[1]), to: null, amount, muxedId: null };
      return { kind: "token_move", from: String(t[1]), to: String(t[2]), amount, muxedId };
    }
    default:
      return null;
  }
}
