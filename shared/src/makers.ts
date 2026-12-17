// Off-chain maker registry: deployments/makers.json (name, RFQ endpoint,
// strategy), checked against the market's on-chain maker_key. A maker is used
// only if the contract knows it and its registered quote key is the one we
// verify signatures with: the config can add an endpoint, never a key.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, scValToNative } from "@stellar/stellar-sdk";
import { ROOT } from "./chain.ts";
import { simulateRaw } from "./quote.ts";
import { RfqAggregator } from "./rfq.ts";

export interface MakerConfig {
  id: string;
  name: string;
  operator: string;
  address: string;
  identity?: string;
  signer_identity?: string;
  rfq_url: string;
  enabled?: boolean; // default true; false = registered on-chain but not polled by the aggregator
  strategy: { summary: string; spread_mult?: Record<string, number>; cap_mult?: Record<string, number>; hedge?: boolean };
}

export interface Maker extends MakerConfig {
  /** 32-byte ed25519 quote key, read from the contract. */
  pubkey: Buffer;
}

export const MAKERS_FILE = process.env.MAKERS_FILE ?? join(ROOT, "deployments", "makers.json");

export function loadMakerConfig(path = MAKERS_FILE): MakerConfig[] {
  const j = JSON.parse(readFileSync(path, "utf8"));
  const seen = new Set<string>();
  for (const m of j.makers as MakerConfig[]) {
    if (!m.id || !m.address || !m.rfq_url) throw new Error(`makers.json: entry ${JSON.stringify(m).slice(0, 80)} needs id, address, rfq_url`);
    if (seen.has(m.id) || seen.has(m.address)) throw new Error(`makers.json: duplicate maker ${m.id}`);
    seen.add(m.id).add(m.address);
  }
  return j.makers;
}

export type KeyReader = (address: string) => Promise<Buffer | null>;

export const chainKeyReader = (market: string, source: string): KeyReader => async (address) => {
  const v = scValToNative(await simulateRaw(market, "maker_key", [new Address(address).toScVal()], source));
  return v ? Buffer.from(v) : null;
};

export interface Registry {
  makers: Maker[]; // verified on chain
  unverified: { id: string; address: string; reason: string }[];
}

/** Every configured maker, with its on-chain key; those the contract does not know are listed as unverified. */
export async function loadRegistry(readKey: KeyReader, configs = loadMakerConfig()): Promise<Registry> {
  const out: Registry = { makers: [], unverified: [] };
  await Promise.all(
    configs.map(async (c) => {
      try {
        const key = await readKey(c.address);
        if (!key || key.length !== 32) out.unverified.push({ id: c.id, address: c.address, reason: "not registered on the market (maker_key is none)" });
        else out.makers.push({ ...c, pubkey: Buffer.from(key) });
      } catch (e) {
        out.unverified.push({ id: c.id, address: c.address, reason: `maker_key read failed: ${String((e as Error).message).slice(0, 120)}` });
      }
    }),
  );
  const order = new Map(configs.map((c, i) => [c.id, i]));
  out.makers.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return out;
}

/** An aggregator over the registry read from chain, re-verified every `refreshMs` (makers can be added or removed on-chain). */
export function liveAggregator(market: string, source: string, opts: { refreshMs?: number; timeoutMs?: number } = {}) {
  const readKey = chainKeyReader(market, source);
  let cache: { at: number; reg: Registry } | null = null;
  const registry = async () => {
    if (!cache || Date.now() - cache.at > (opts.refreshMs ?? 300_000)) cache = { at: Date.now(), reg: await loadRegistry(readKey) };
    return cache.reg;
  };
  const agg = new RfqAggregator({ market, makers: async () => (await registry()).makers, timeoutMs: opts.timeoutMs ?? Number(process.env.RFQ_TIMEOUT_MS ?? 1500) });
  return Object.assign(agg, { registry });
}
