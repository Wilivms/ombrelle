// Self-registered makers (market `join_as_maker`, DECISIONS E18).
//
// Anyone with 100 USDC in its vault can register a quote key and an RFQ URL
// on-chain. The URL is hostile until proven otherwise, so it is only ever
// fetched through `safeFetchJson`:
//   - https only, port 443, no credentials in the URL;
//   - every address the host resolves to must be public (no loopback, private,
//     link-local, CGNAT, multicast, documentation, NAT64/6to4/Teredo…), and the
//     connection goes to the address that was checked (no DNS rebinding);
//   - redirects (307/308 only, at most 2) are checked the same way;
//   - 1.5 s for the whole exchange, 16 KiB response cap, JSON only.
// The aggregator adds a cooldown that doubles on each failure and asks at most
// `maxOpenPerRequest` of them per RFQ. Every quote is still verified against
// the key read from the contract (`maker_key`), like the team's own makers.
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Address, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { simulateRaw } from "./quote.ts";
import type { KeyReader, Maker } from "./makers.ts";
import { RfqRejected, type RfqRequest, type RfqResponse } from "./rfq.ts";
import { quoteFromJson } from "./quote.ts";

export const OPEN_MAKER_LIMITS = {
  timeoutMs: 1500,
  maxBytes: 16 * 1024,
  maxRedirects: 2,
  /** self-registered makers asked per RFQ (the team's makers are always asked) */
  maxOpenPerRequest: 4,
  /** base cooldown after a failure; doubles per consecutive failure */
  cooldownMs: 30_000,
  maxCooldownMs: 15 * 60_000,
  /** URLs longer than the contract allows are refused anyway */
  maxUrlLength: 128,
};

/** Stable short id for a self-registered maker: `open-GABCD…WXYZ` → `open-gabcdwxyz`. */
export const openMakerId = (address: string) => `open-${address.slice(0, 5).toLowerCase()}${address.slice(-4).toLowerCase()}`;

/** Display name: the URL's host (sanitised), never free text from the maker. */
export function openMakerName(address: string, url: string | null | undefined): string {
  let host = "";
  try {
    host = new URL(String(url)).hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 48);
  } catch {
    host = "";
  }
  return `${host || `${address.slice(0, 5)}…${address.slice(-4)}`} (self-registered)`;
}

// ------------------------------------------------------------------ addresses

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  // ::ffff:0:0/96 is not listed: BlockList would then match every IPv4 address; mapped addresses are refused below
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** True only for a globally routable unicast address. */
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v === 6) {
    if (/^(0{0,4}:){0,5}:?ffff:/i.test(ip)) return false; // IPv4-mapped (dotted or hex): refused outright
    return !blocked.check(ip, "ipv6");
  }
  return false;
}

export class UnsafeUrl extends Error {}

/** Static checks on a maker URL (no network). Returns the parsed URL or throws UnsafeUrl. */
export function checkMakerUrl(raw: string, limits = OPEN_MAKER_LIMITS): URL {
  if (typeof raw !== "string" || raw.length > limits.maxUrlLength) throw new UnsafeUrl("URL too long");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UnsafeUrl("not a URL");
  }
  if (u.protocol !== "https:") throw new UnsafeUrl("https only");
  if (u.username || u.password) throw new UnsafeUrl("credentials in URL");
  if (u.port && u.port !== "443") throw new UnsafeUrl("port 443 only");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicIp(host)) throw new UnsafeUrl(`${host} is not a public address`);
  if (!isIP(host) && (!host.includes(".") || /\.(localhost|local|internal|lan|home|corp|intranet)$/i.test(host) || host === "localhost"))
    throw new UnsafeUrl(`${host} is not a public host name`);
  return u;
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

/** Resolve `host`; every answer must be public. Returns the first one (the one we connect to). */
export async function resolvePublic(host: string, resolve: Resolver = systemResolver): Promise<{ address: string; family: number }> {
  const h = host.replace(/^\[|\]$/g, "");
  const addrs = isIP(h) ? [{ address: h, family: isIP(h) }] : await resolve(h);
  if (!addrs.length) throw new UnsafeUrl(`${host} does not resolve`);
  for (const a of addrs) if (!isPublicIp(a.address)) throw new UnsafeUrl(`${host} resolves to ${a.address}, not a public address`);
  return addrs[0];
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  resolve?: Resolver;
  /** test hook: perform one HTTPS POST to an already-checked address */
  transport?: (u: URL, address: { address: string; family: number }, body: string, opts: { maxBytes: number; signal: AbortSignal }) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>;
}

function httpsPost(u: URL, a: { address: string; family: number }, body: string, o: { maxBytes: number; signal: AbortSignal }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const req = request(
      {
        protocol: "https:",
        host: a.address, // connect to the checked address
        family: a.family,
        port: 443,
        path: `${u.pathname}${u.search}`,
        method: "POST",
        servername: isIP(host) ? undefined : host, // SNI + certificate checked against the real host name
        headers: { host: u.host, "content-type": "application/json", accept: "application/json", "user-agent": "ombrelle-gateway", "content-length": Buffer.byteLength(body) },
        signal: o.signal,
        agent: false,
      },
      (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > o.maxBytes) {
            req.destroy(new UnsafeUrl(`response over ${o.maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** POST `body` as JSON to a hostile URL under the rules at the top of this file. */
export async function safeFetchJson(raw: string, body: unknown, o: SafeFetchOptions = {}): Promise<{ status: number; json: any }> {
  const timeoutMs = o.timeoutMs ?? OPEN_MAKER_LIMITS.timeoutMs;
  const maxBytes = o.maxBytes ?? OPEN_MAKER_LIMITS.maxBytes;
  const maxRedirects = o.maxRedirects ?? OPEN_MAKER_LIMITS.maxRedirects;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new UnsafeUrl(`no answer within ${timeoutMs} ms`)), timeoutMs);
  const onAbort = () => ac.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const payload = JSON.stringify(body);
  try {
    let u = checkMakerUrl(raw);
    for (let hop = 0; ; hop++) {
      const a = await resolvePublic(u.hostname, o.resolve);
      if (ac.signal.aborted) throw ac.signal.reason;
      const r = await (o.transport ?? httpsPost)(u, a, payload, { maxBytes, signal: ac.signal });
      if (r.status === 307 || r.status === 308) {
        if (hop >= maxRedirects) throw new UnsafeUrl("too many redirects");
        const loc = r.headers.location;
        if (typeof loc !== "string") throw new UnsafeUrl("redirect without location");
        u = checkMakerUrl(new URL(loc, u).toString());
        continue;
      }
      if (r.status >= 300 && r.status < 400) throw new UnsafeUrl(`redirect ${r.status} not followed (307/308 only)`);
      if (r.body.length > maxBytes) throw new UnsafeUrl(`response over ${maxBytes} bytes`);
      const ct = String(r.headers["content-type"] ?? "");
      if (!/^application\/json\b/i.test(ct)) throw new UnsafeUrl(`content-type ${ct.slice(0, 40) || "missing"}, JSON expected`);
      let json: any;
      try {
        json = JSON.parse(r.body);
      } catch {
        throw new UnsafeUrl("invalid JSON");
      }
      return { status: r.status, json };
    }
  } catch (e) {
    if (ac.signal.aborted && ac.signal.reason instanceof Error) throw ac.signal.reason;
    throw e;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

/** requestQuote (rfq.ts) for a self-registered maker: same HTTP contract, hostile-URL rules. */
export async function requestQuoteSafe(req: RfqRequest, url: string, signal?: AbortSignal, o: SafeFetchOptions = {}): Promise<RfqResponse> {
  const { status, json: j } = await safeFetchJson(`${url.replace(/\/+$/, "")}/rfq`, req, { ...o, signal });
  if (status === 422 && j?.detail?.error) throw new RfqRejected(String(j.detail.error).slice(0, 60), String(j.detail.detail ?? "").slice(0, 200));
  if (status !== 200) throw new Error(`maker ${status}`);
  if (!j?.quote || typeof j.signature !== "string" || !/^[0-9a-f]{128}$/i.test(j.signature)) throw new Error("malformed quote response");
  return {
    quote: quoteFromJson(j.quote),
    signature: Buffer.from(j.signature, "hex"),
    market: String(j.market),
    premium: String(j.premium ?? ""),
    unitPrice: String(j.unit_price ?? ""),
    pricing: {}, // a stranger's model details are not relayed
    degraded: !!j.degraded,
  };
}

// ------------------------------------------------------------------ discovery

export type UrlReader = (address: string) => Promise<string | null>;

export const chainUrlReader = (market: string, source: string): UrlReader => async (address) => {
  const v = scValToNative(await simulateRaw(market, "maker_url", [new Address(address).toScVal()], source));
  return typeof v === "string" ? v : v ? String(v) : null;
};

export interface OpenMakerSourceOptions {
  /** the indexer's discovery list (built from join_as_maker / maker_left events) */
  list: () => Promise<{ address: string }[]>;
  readKey: KeyReader;
  readUrl: UrlReader;
  /** never more than this many self-registered makers are tracked */
  maxTracked?: number;
}

/**
 * Self-registered makers, re-read from the contract: the indexer only says who
 * to look at; the key and the URL used are the ones `maker_key` / `maker_url`
 * return now. A maker that left or was removed has no key and is dropped.
 */
export async function loadOpenMakers(o: OpenMakerSourceOptions): Promise<{ makers: Maker[]; skipped: { address: string; reason: string }[] }> {
  const listed = (await o.list()).slice(0, o.maxTracked ?? 50);
  const makers: Maker[] = [];
  const skipped: { address: string; reason: string }[] = [];
  await Promise.all(
    listed.map(async ({ address }) => {
      try {
        const [key, url] = await Promise.all([o.readKey(address), o.readUrl(address)]);
        if (!key || key.length !== 32) return skipped.push({ address, reason: "no key on chain" });
        if (!url) return skipped.push({ address, reason: "no URL on chain" });
        checkMakerUrl(url);
        makers.push({
          id: openMakerId(address),
          name: openMakerName(address, url),
          operator: "self-registered (join_as_maker)",
          address,
          rfq_url: url.replace(/\/+$/, ""),
          enabled: true,
          open: true,
          strategy: { summary: "self-registered maker: strategy not published", hedge: false },
          pubkey: Buffer.from(key),
        });
      } catch (e) {
        skipped.push({ address, reason: String((e as Error).message).slice(0, 120) });
      }
    }),
  );
  makers.sort((a, b) => (a.address < b.address ? -1 : 1));
  return { makers, skipped };
}

/** The indexer's list as `loadOpenMakers` wants it. */
export const indexerOpenList = (indexerUrl: string, f: typeof fetch = fetch) => async () => {
  const r = await f(`${indexerUrl}/makers?open=1`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`indexer ${r.status}`);
  const j: any = await r.json();
  return (j.makers ?? []).filter((m: any) => typeof m?.address === "string" && /^G[A-Z2-7]{55}$/.test(m.address)).map((m: any) => ({ address: m.address }));
};

// ------------------------------------------------------------------ backing

/** The market's MAKER_MIN_USDC: free USDC a self-registered maker keeps in its vault. */
export const MAKER_MIN_USDC = 100n * 10_000_000n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * What a fill would take from the maker's vault, mirroring the contract
 * (payoff.rs collateral, fill_rfq / secondary_fill): null = the vault covers it
 * and keeps MAKER_MIN_USDC free, else why not. buy_back uses the instrument's
 * full collateral per unit, an upper bound of the pool share.
 */
export function vaultShortfall(
  q: { instrument: { type: string; legs: number[] }; side: number; size: bigint; premium: bigint },
  strikes: bigint[],
  vault: { usdc: bigint; xlm: bigint },
): string | null {
  const [k1, k2] = strikes;
  const coll = q.instrument.type === "Put" ? ceilDiv(q.size * k1, 10_000_000n)
    : q.instrument.type === "CoveredCall" ? q.size
    : ceilDiv(q.size * (k2 - k1), 10_000_000n);
  const inXlm = q.instrument.type === "CoveredCall";
  let usdc = vault.usdc;
  if (q.side === 0 || q.side === 3) {
    // maker writes (buy) or returns the writer's collateral (buy_back), then receives the premium
    if (inXlm ? vault.xlm < coll : usdc < coll) return `vault holds ${inXlm ? vault.xlm : usdc}, collateral ${coll} needed`;
    usdc = usdc - (inXlm ? 0n : coll) + q.premium;
  } else {
    if (usdc < q.premium) return `vault holds ${usdc}, premium ${q.premium} needed`;
    usdc -= q.premium;
  }
  return usdc < MAKER_MIN_USDC ? `vault would keep ${usdc} USDC free, ${MAKER_MIN_USDC} required` : null;
}

/** checkOpenQuote for liveAggregator: reads the maker's vault and the legs' strikes from the contract. */
export function vaultCheck(market: string, source: string, tokens: { usdc: string; xlm: string }) {
  const strikes = new Map<number, bigint>(); // series are immutable
  const read = async (fn: string, args: any[]) => scValToNative(await simulateRaw(market, fn, args, source));
  return async (m: Maker, res: RfqResponse): Promise<string | null> => {
    const q = res.quote;
    for (const id of q.instrument.legs) {
      if (!strikes.has(id)) strikes.set(id, BigInt((await read("series", [nativeToScVal(id, { type: "u32" })])).strike));
    }
    const bal = (t: string) => read("maker_balance", [new Address(m.address).toScVal(), new Address(t).toScVal()]).then((v) => BigInt(v));
    const [usdc, xlm] = await Promise.all([bal(tokens.usdc), bal(tokens.xlm)]);
    return vaultShortfall(q, q.instrument.legs.map((id) => strikes.get(id)!), { usdc, xlm });
  };
}
