// CAP-84 muxed addresses: W... = contract address + u64 id, M... = account + id.
import { StrKey } from "@stellar/stellar-sdk";

const pack = (raw32: Uint8Array, id: bigint) => {
  if (id < 0n || id > 0xffff_ffff_ffff_ffffn) throw new RangeError(`muxed id out of u64 range: ${id}`);
  const b = Buffer.alloc(40);
  Buffer.from(raw32).copy(b, 0);
  b.writeBigUInt64BE(id, 32);
  return b;
};

/** `addr` (C... or G...) with client `id` as a muxed strkey (W... or M...). */
export function muxedStrkey(addr: string, id: bigint | number | string): string {
  const n = BigInt(id);
  if (StrKey.isValidContract(addr)) return StrKey.encodeMuxedContract(pack(StrKey.decodeContract(addr), n));
  if (StrKey.isValidEd25519PublicKey(addr)) return StrKey.encodeMed25519PublicKey(pack(StrKey.decodeEd25519PublicKey(addr), n));
  throw new Error(`not a contract or account address: ${addr}`);
}

/** Split W.../M... into the underlying address and id; a plain C.../G... has id null. */
export function parseMuxed(s: string): { address: string; id: bigint | null } {
  if (StrKey.isValidMuxedContract(s)) {
    const raw = Buffer.from(StrKey.decodeMuxedContract(s));
    return { address: StrKey.encodeContract(raw.subarray(0, 32)), id: raw.readBigUInt64BE(32) };
  }
  if (StrKey.isValidMed25519PublicKey(s)) {
    const raw = Buffer.from(StrKey.decodeMed25519PublicKey(s));
    return { address: StrKey.encodeEd25519PublicKey(raw.subarray(0, 32)), id: raw.readBigUInt64BE(32) };
  }
  if (StrKey.isValidContract(s) || StrKey.isValidEd25519PublicKey(s)) return { address: s, id: null };
  throw new Error(`not a Stellar address: ${s}`);
}
