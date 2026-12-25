// Off-chain maker registry: deployments/makers.json (name, RFQ endpoint,
// strategy), checked against the market's on-chain maker_key. A maker is used
// only if the contract knows it and its registered quote key is the one we
// verify signatures with: the config can add an endpoint, never a key.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, scValToNative } from "@stellar/stellar-sdk";
import { ROOT } from "./chain.ts";
import { simulateRaw } from "./quote.ts";
import { RfqAggregator, type RfqResponse } from "./rfq.ts";
import { chainUrlReader, loadOpenMakers, requestQuoteSafe, OPEN_MAKER_LIMITS, type OpenListEntry, type VaultReader } from "./openmakers.ts";

export interface MakerConfig {
  id: string;
  name: string;
  operator: string;
  address: string;
  identity?: string;
  signer_identity?: string;
  rfq_url: string;
  enabled?: boolean; // default true; false = registered on-chain but not polled by the aggregator
  /** self-registered on-chain (join_as_maker): hostile URL, fetched only through openmakers.ts */
  open?: boolean;
  /** self-registered, and its program runs on our hosted-maker service (DECISIONS E24) */
  hosted?: boolean;
  strategy: { summary: string; spread_mult?: Record<string, number>; cap_mult?: Record<string, number>; hedge?: boolean };
}

export interface Maker extends MakerConfig {
  /** 32-byte ed25519 quote key, read from the contract. */
  pubkey: Buffer;
}

export const MAKERS_FILE = process.env.MAKERS_FILE ?? join(ROOT, "deployments", "makers.json");

/**
 * Per-deployment endpoint overrides: MAKER_URLS='{"reference":"https://...","mistral":"https://..."}'.
 * makers.json keeps the local (pm2) URLs; hosted services set their public ones. Only URLs can be
 * overridden here, never addresses or keys.
 */
export function makerUrlOverrides(env = process.env.MAKER_URLS): Record<string, string> {
  if (!env) return {};
  // JSON {"id":"url"} or the env-friendly form id=url,id2=url2
  const o: Record<string, unknown> = env.trim().startsWith("{")
    ? JSON.parse(env)
    : Object.fromEntries(env.split(",").filter((x) => x.trim()).map((x) => [x.slice(0, x.indexOf("=")).trim(), x.slice(x.indexOf("=") + 1).trim()]));
  for (const [id, url] of Object.entries(o)) if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error(`MAKER_URLS: bad URL for ${id}`);
  return o as Record<string, string>;
}

export function loadMakerConfig(path = MAKERS_FILE, overrides = makerUrlOverrides()): MakerConfig[] {
  const j = JSON.parse(readFileSync(path, "utf8"));
  const seen = new Set<string>();
  for (const m of j.makers as MakerConfig[]) {
    if (!m.id || !m.address || !m.rfq_url) throw new Error(`makers.json: entry ${JSON.stringify(m).slice(0, 80)} needs id, address, rfq_url`);
    if (seen.has(m.id) || seen.has(m.address)) throw new Error(`makers.json: duplicate maker ${m.id}`);
    seen.add(m.id).add(m.address);
    if (overrides[m.id]) m.rfq_url = overrides[m.id].replace(/\/+$/, "");
  }
  return j.makers;
}

export type KeyReader = (address: string) => Promise<Buffer | null>;

export const chainKeyReader = (market: string, source: string): KeyReader => async (address) => {
  const v = scValToNative(await simulateRaw(market, "maker_key", [new Address(address).toScVal()], source));
  return v ? Buffer.from(v) : null;
};

export interface Registry {
  makers: Maker[]; // verified on chain (the team's, then self-registered ones)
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

export interface LiveOptions {
  refreshMs?: number;
  timeoutMs?: number;
  /** discovery list of self-registered makers (the indexer's /makers?open=1); omitted = team makers only */
  openList?: () => Promise<OpenListEntry[]>;
  /** a self-registered maker's free vault on-chain (gateway: chainVaultReader): filters and ranks discovery */
  readVault?: VaultReader;
  /** base URL of the hosted-maker service, to label the makers it runs */
  hostedBase?: string;
  /** can a self-registered maker's vault back its quote? (gateway: vaultCheck) */
  checkOpenQuote?: (m: Maker, res: RfqResponse) => Promise<string | null>;
}

/**
 * An aggregator over the registry read from chain, re-verified every `refreshMs`
 * (makers can be added or removed on-chain). Self-registered makers are re-read
 * every minute: their key and URL come from the contract, never from the list.
 */
export function liveAggregator(market: string, source: string, opts: LiveOptions = {}) {
  const readKey = chainKeyReader(market, source);
  const readUrl = chainUrlReader(market, source);
  let cache: { at: number; reg: Registry } | null = null;
  let open: { at: number; makers: Maker[]; skipped: { address: string; reason: string }[] } = { at: 0, makers: [], skipped: [] };
  const team = async () => {
    if (!cache || Date.now() - cache.at > (opts.refreshMs ?? 300_000)) cache = { at: Date.now(), reg: await loadRegistry(readKey) };
    return cache.reg;
  };
  // one refresh at a time, shared by every request: up to ~160 reads. A list under 3 minutes old answers meanwhile
  let refreshing: Promise<typeof open> | null = null;
  const openMakers = async () => {
    const age = Date.now() - open.at;
    if (!opts.openList || age < 60_000) return open;
    refreshing ??= refreshOpen(age < 180_000).finally(() => (refreshing = null));
    return age < 180_000 ? open : refreshing;
  };
  const refreshOpen = async (background: boolean) => {
    try {
      const teamAddrs = new Set((await team()).makers.map((m) => m.address).concat(loadMakerConfig().map((c) => c.address)));
      const r = await loadOpenMakers({ list: async () => (await opts.openList!()).filter((x) => !teamAddrs.has(x.address)), readKey, readUrl, readVault: opts.readVault, background, hostedBase: opts.hostedBase });
      open = { at: Date.now(), ...r };
    } catch (e) {
      open = { ...open, at: Date.now() }; // keep the last good list; retry in a minute
      console.error(JSON.stringify({ level: "warn", msg: "open maker discovery failed", error: String((e as Error).message).slice(0, 160) }));
    }
    return open;
  };
  const registry = async (): Promise<Registry & { open_skipped: { address: string; reason: string }[] }> => {
    const [t, o] = await Promise.all([team(), openMakers()]);
    return { makers: [...t.makers, ...o.makers], unverified: t.unverified, open_skipped: o.skipped };
  };
  const timeoutMs = opts.timeoutMs ?? Number(process.env.RFQ_TIMEOUT_MS ?? 1500);
  const agg = new RfqAggregator({
    market,
    makers: async () => (await registry()).makers,
    timeoutMs,
    fetchOpenQuote: (req, url, signal) => requestQuoteSafe(req, url, signal, { timeoutMs: timeoutMs + 500 }), // the aggregator's limit ends it first
    checkOpenQuote: opts.checkOpenQuote,
    maxOpenPerRequest: OPEN_MAKER_LIMITS.maxOpenPerRequest,
    maxHostedPerRequest: OPEN_MAKER_LIMITS.maxHostedPerRequest,
    cooldownMs: OPEN_MAKER_LIMITS.cooldownMs,
    maxCooldownMs: OPEN_MAKER_LIMITS.maxCooldownMs,
  });
  return Object.assign(agg, { registry });
}
