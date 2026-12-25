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
// The aggregator adds a cooldown that doubles on repeated failures and asks at most
// `maxOpenPerRequest` of them per RFQ, plus `maxHostedPerRequest` of those whose
// program we host. Every quote is still verified against
// the key read from the contract (`maker_key`), like the team's own makers.
import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Address, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { simulateRaw } from "./quote.ts";
import type { KeyReader, Maker } from "./makers.ts";
import { RfqRejected, signedPrices, type RfqRequest, type RfqResponse } from "./rfq.ts";
import { quoteFromJson } from "./quote.ts";
import { HOSTED_LABEL } from "./hosted.ts";

export const OPEN_MAKER_LIMITS = {
  timeoutMs: 1500,
  maxBytes: 16 * 1024,
  maxRedirects: 2,
  /** self-registered makers asked per RFQ (the team's makers are always asked), and hosted ones, in their own places */
  maxOpenPerRequest: 4,
  maxHostedPerRequest: 4,
  /** base cooldown after a failure; doubles per consecutive failure */
  cooldownMs: 30_000,
  maxCooldownMs: 15 * 60_000,
  /** URLs longer than the contract allows are refused anyway */
  maxUrlLength: 128,
  /** discovery: on-chain vault reads per refresh (candidates, best indexer-reported vault first), for each of the two groups */
  maxReads: 25,
  /** discovery: self-registered makers kept per refresh, ranked by on-chain free vault, for each of the two groups */
  maxTracked: 20,
  /** a vault under both can't back the smallest quote (10 XLM: a put needs ~1 USDC, a covered call 10 XLM) */
  minBackingUsdc: 10_000_000n,
  minBackingXlm: 100_000_000n,
};

/** Stable short id for a self-registered maker: `open-GABCD…WXYZ` → `open-gabcdwxyz`. */
export const openMakerId = (address: string) => `open-${address.slice(0, 5).toLowerCase()}${address.slice(-4).toLowerCase()}`;

/** Display name: the URL's host (sanitised), never free text from the maker. */
export function openMakerName(address: string, url: string | null | undefined): string {
  let host = "";
  try {
    host = new URL(String(url)).hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "");
    // A long host keeps its end, which names the domain; cutting the end would show
    // a different, possibly look-alike, domain (e.g. "bank.example.attacker.net").
    if (host.length > 48) host = `…${host.slice(-47)}`;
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
  /** test hook: perform one HTTPS request to an already-checked address (GET when the body is null) */
  transport?: (u: URL, address: { address: string; family: number }, body: string | null, opts: { maxBytes: number; signal: AbortSignal }) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>;
}

/** Connections kept a minute between requests: a new TLS handshake costs the gateway 11 ms of CPU, more than a whole
 *  answer. Node keeps them apart by address and host name, so one is only reused for the address that was just checked. */
const kept = new Agent({ keepAlive: true, maxFreeSockets: 4, timeout: 60_000 });

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
/** A kept connection may have been closed by the other side at that very moment: once more on a new one. */
const httpsRequest = (u: URL, a: { address: string; family: number }, body: string | null, o: { maxBytes: number; signal: AbortSignal }): Promise<Reply> =>
  httpsOnce(u, a, body, o, kept).catch((e) => {
    if (e?.reused && !o.signal.aborted) return httpsOnce(u, a, body, o, false);
    throw e;
  });

function httpsOnce(u: URL, a: { address: string; family: number }, body: string | null, o: { maxBytes: number; signal: AbortSignal }, agent: Agent | false) {
  return new Promise<Reply>((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const req = request(
      {
        protocol: "https:",
        host: a.address, // connect to the checked address
        family: a.family,
        port: 443,
        path: `${u.pathname}${u.search}`,
        method: body === null ? "GET" : "POST",
        servername: isIP(host) ? undefined : host, // SNI + certificate checked against the real host name
        headers: {
          host: u.host, accept: "application/json", "user-agent": "ombrelle-gateway",
          ...(body === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        },
        signal: o.signal,
        agent,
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
    req.on("error", (e: any) => reject(req.reusedSocket && (e.code === "ECONNRESET" || e.code === "EPIPE") ? Object.assign(e, { reused: true }) : e));
    req.end(body ?? undefined);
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
  const payload = body === null ? null : JSON.stringify(body);
  try {
    let u = checkMakerUrl(raw);
    for (let hop = 0; ; hop++) {
      const a = await resolvePublic(u.hostname, o.resolve);
      if (ac.signal.aborted) throw ac.signal.reason;
      const r = await (o.transport ?? httpsRequest)(u, a, payload, { maxBytes, signal: ac.signal });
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
      if (!/^application\/json\b/i.test(ct)) throw new UnsafeUrl(`content-type ${ct.replace(/[^\w/.+;= -]/g, "").slice(0, 40) || "missing"}, JSON expected`);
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
  // a stranger's free text is never relayed to users: a short snake_case code survives, the detail does not
  if (status === 422 && j?.detail?.error) {
    const code = String(j.detail.error);
    throw new RfqRejected(/^[a-z][a-z0-9_]{0,39}$/.test(code) ? code : "rejected", "");
  }
  // up, and says the request is wrong: a rejection like any other, never a cooldown (same rule as requestQuote)
  if (status === 422 || status === 400) throw new RfqRejected("bad_request", "");
  if (status !== 200) throw new Error(`maker ${status}`);
  if (!j?.quote || typeof j.signature !== "string" || !/^[0-9a-f]{128}$/i.test(j.signature)) throw new Error("malformed quote response");
  return {
    quote: quoteFromJson(j.quote),
    signature: Buffer.from(j.signature, "hex"),
    market: String(j.market),
    ...signedPrices(quoteFromJson(j.quote)), // the JSON's premium / unit_price are ignored
    pricing: {}, // a stranger's model details are not relayed
    degraded: !!j.degraded,
  };
}

/** Is a self-registered maker up? Its optional `GET /health`, through the same guarded fetch as its quotes, asked at
 *  most once a minute per URL. Only whether it answered `ok: true` is kept. */
export class HealthProbe {
  private seen = new Map<string, { at: number; up: Promise<boolean> }>();
  private o: SafeFetchOptions;
  private now: () => number;
  constructor(o: SafeFetchOptions = {}, now: () => number = Date.now) {
    this.o = o;
    this.now = now;
  }
  up(url: string): Promise<boolean> {
    const hit = this.seen.get(url);
    if (hit && this.now() - hit.at < 60_000) return hit.up;
    if (this.seen.size > 200) this.seen.clear();
    const up = safeFetchJson(`${url.replace(/\/+$/, "")}/health`, null, this.o).then((r) => r.status === 200 && r.json?.ok === true, () => false);
    this.seen.set(url, { at: this.now(), up });
    return up;
  }
}

/** How a self-registered maker is shown. One whose program we host (its on-chain URL is under `hostedBase`) says so. */
export function openMakerLabel(address: string, url: string, hostedBase?: string): { name: string; operator: string; hosted: boolean } {
  const hosted = !!hostedBase && url.startsWith(`${hostedBase.replace(/\/+$/, "")}/h/`);
  return hosted
    ? { name: `Hosted maker ${address.slice(0, 5)}…${address.slice(-4)}`, operator: HOSTED_LABEL, hosted }
    : { name: openMakerName(address, url), operator: "self-registered (join_as_maker)", hosted };
}

// ------------------------------------------------------------------ discovery

/** At most `n` at a time: a refresh is up to ~160 reads, and an RPC node refuses a burst. `pauseMs` spaces them out. */
function limiter(n: number, pauseMs = 0) {
  let free = n;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      return await f();
    } finally {
      const done = () => {
        const next = waiting.shift();
        if (next) next();
        else free++;
      };
      if (pauseMs) setTimeout(done, pauseMs);
      else done();
    }
  };
}
/** A busy node refuses a read now and then: once more before giving up, unless the contract itself said no. */
const twice = <T>(f: () => Promise<T>): Promise<T> =>
  f().catch(async (e) => {
    if (/Error\(Contract/.test(String((e as any)?.message))) throw e;
    await new Promise((r) => setTimeout(r, 150));
    return f();
  });

export type UrlReader = (address: string) => Promise<string | null>;

export const chainUrlReader = (market: string, source: string): UrlReader => async (address) => {
  const v = scValToNative(await simulateRaw(market, "maker_url", [new Address(address).toScVal()], source));
  return typeof v === "string" ? v : v ? String(v) : null;
};

export interface OpenListEntry {
  address: string;
  /** the indexer's vault balances (from maker_funds events): only orders which vaults are read on-chain */
  usdc?: bigint;
  xlm?: bigint;
  /** the indexer's copy of the URL: only decides whose places the maker competes for */
  url?: string;
}

export type VaultReader = (address: string) => Promise<{ usdc: bigint; xlm: bigint }>;

export interface OpenMakerSourceOptions {
  /** the indexer's discovery list (built from join_as_maker / maker_left events) */
  list: () => Promise<OpenListEntry[]>;
  readKey: KeyReader;
  readUrl: UrlReader;
  /** the maker's free vault on-chain; omitted = no vault filter or ranking (tests, tools) */
  readVault?: VaultReader;
  /** on-chain vault reads per refresh and group */
  maxReads?: number;
  /** never more than this many self-registered makers are tracked in each group */
  maxTracked?: number;
  /** nobody is waiting: read slowly, or the burst freezes the quotes in flight on a small server (DECISIONS E27) */
  background?: boolean;
  /** base URL of the hosted-maker service: makers whose on-chain URL is under it are labelled as hosted */
  hostedBase?: string;
}

export const chainVaultReader = (market: string, source: string, tokens: { usdc: string; xlm: string }): VaultReader => async (address) => {
  const bal = async (t: string) =>
    BigInt(scValToNative(await simulateRaw(market, "maker_balance", [new Address(address).toScVal(), new Address(t).toScVal()], source)));
  const [usdc, xlm] = await Promise.all([bal(tokens.usdc), bal(tokens.xlm)]);
  return { usdc, xlm };
};

/**
 * Self-registered makers, re-read from the contract: the indexer only says who
 * to look at; the key and the URL used are the ones `maker_key` / `maker_url`
 * return now. A maker that left or was removed has no key and is dropped.
 *
 * Crowding: at most `maxReads` vaults are read on-chain per refresh (the
 * indexer's event-derived balances pick which), makers whose vault can't back
 * the smallest quote are skipped, and the `maxTracked` richest free vaults are
 * kept. Empty sybil registrations therefore can't push funded makers out, and
 * hosted makers are ranked apart, so they can't push out those who run their own.
 */
export async function loadOpenMakers(o: OpenMakerSourceOptions): Promise<{ makers: Maker[]; skipped: { address: string; reason: string }[] }> {
  const all = await o.list();
  const slot = o.background ? limiter(2, 100) : limiter(8), read = <T>(f: () => Promise<T>) => slot(() => twice(f));
  const isHosted = (x: OpenListEntry) => openMakerLabel(x.address, x.url ?? "", o.hostedBase).hosted;
  const [own, hosted] = await Promise.all([all.filter((x) => !isHosted(x)), all.filter(isHosted)].map((list) => loadGroup(o, list, read)));
  return { makers: [...own.makers, ...hosted.makers], skipped: [...own.skipped, ...hosted.skipped] };
}

async function loadGroup(o: OpenMakerSourceOptions, all: OpenListEntry[], chainRead: <T>(f: () => Promise<T>) => Promise<T>): Promise<{ makers: Maker[]; skipped: { address: string; reason: string }[] }> {
  const L = OPEN_MAKER_LIMITS;
  const maxTracked = o.maxTracked ?? L.maxTracked;
  const skipped: { address: string; reason: string }[] = [];
  const byHint = (a: OpenListEntry, b: OpenListEntry) =>
    (b.usdc ?? 0n) > (a.usdc ?? 0n) ? 1 : (b.usdc ?? 0n) < (a.usdc ?? 0n) ? -1
    : (b.xlm ?? 0n) > (a.xlm ?? 0n) ? 1 : (b.xlm ?? 0n) < (a.xlm ?? 0n) ? -1 : a.address < b.address ? -1 : 1;
  let ranked: { address: string; usdc: bigint; xlm: bigint }[];
  if (o.readVault) {
    const candidates = [...all].sort(byHint).slice(0, o.maxReads ?? L.maxReads);
    const read = await Promise.all(candidates.map(async ({ address }) => {
      try {
        return { address, ...(await chainRead(() => o.readVault!(address))) };
      } catch (e) {
        skipped.push({ address, reason: `vault read failed: ${String((e as Error).message).slice(0, 80)}` });
        return null;
      }
    }));
    ranked = [];
    for (const v of read) {
      if (!v) continue;
      if (v.usdc < L.minBackingUsdc && v.xlm < L.minBackingXlm) skipped.push({ address: v.address, reason: "vault can't back any quote" });
      else ranked.push(v);
    }
    ranked.sort((a, b) => byHint(a, b));
  } else {
    ranked = all.map((x) => ({ address: x.address, usdc: 0n, xlm: 0n }));
  }
  const makers: Maker[] = [];
  const rank = new Map(ranked.map((x, i) => [x.address, i]));
  await Promise.all(
    ranked.slice(0, maxTracked).map(async ({ address }) => {
      try {
        const [key, url] = await Promise.all([chainRead(() => o.readKey(address)), chainRead(() => o.readUrl(address))]);
        if (!key || key.length !== 32) return skipped.push({ address, reason: "no key on chain" });
        if (!url) return skipped.push({ address, reason: "no URL on chain" });
        checkMakerUrl(url);
        makers.push({
          id: openMakerId(address),
          ...openMakerLabel(address, url, o.hostedBase),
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
  makers.sort((a, b) => rank.get(a.address)! - rank.get(b.address)!);
  return { makers, skipped };
}

/** The indexer's list as `loadOpenMakers` wants it. */
export const indexerOpenList = (indexerUrl: string, f: typeof fetch = fetch) => async () => {
  const r = await f(`${indexerUrl}/makers?open=1`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`indexer ${r.status}`);
  const j: any = await r.json();
  const amount = (v: unknown): bigint => {
    if (typeof v !== "string" || !/^\d+(\.\d{1,7})?$/.test(v)) return 0n;
    const [int, frac = ""] = v.split(".");
    return BigInt(int) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  };
  return (j.makers ?? [])
    .filter((m: any) => typeof m?.address === "string" && /^[GC][A-Z2-7]{55}$/.test(m.address))
    .map((m: any) => ({ address: m.address, usdc: amount(m.vault_usdc), xlm: amount(m.vault_xlm), ...(typeof m.rfq_url === "string" ? { url: m.rfq_url } : {}) }));
};

// ------------------------------------------------------------------ backing

/** The market's MAKER_MIN_USDC: free USDC needed to join, and left after a USDC withdrawal. Fills ignore it. */
export const MAKER_MIN_USDC = 100n * 10_000_000n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * What a fill would take from the maker's vault, mirroring the contract
 * (payoff.rs collateral, fill_rfq / secondary_fill): null = the vault covers it,
 * else why not; also refuses a premium above the option's maximum payout. The
 * bond is not checked: it sits outside the tradable vault (DECISIONS E18).
 * buy_back uses the instrument's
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
  // the taker pays (buy, buy_back): never more than the option can ever pay out.
  // For a put or a spread that is the collateral (strike x size, width x size).
  // A covered call's payout is in XLM with no USDC ceiling, so it has no bound here.
  if ((q.side === 0 || q.side === 3) && !inXlm && q.premium > coll)
    return `premium ${q.premium} is more than the option can pay (${coll})`;
  const usdc = vault.usdc;
  if (q.side === 0 || q.side === 3) {
    // maker writes (buy) or returns the writer's collateral (buy_back), then receives the premium
    if (inXlm ? vault.xlm < coll : usdc < coll) return `vault holds ${inXlm ? vault.xlm : usdc}, collateral ${coll} needed`;
  } else {
    if (usdc < q.premium) return `vault holds ${usdc}, premium ${q.premium} needed`;
  }
  return null;
}

/** checkOpenQuote for liveAggregator: reads the maker's vault and the legs' strikes from the contract. A balance is kept
 *  5 s and shared by the requests in flight: a fill in between is caught by the contract, which takes nothing it can't. */
export function vaultCheck(market: string, source: string, tokens: { usdc: string; xlm: string }) {
  const strikes = new Map<number, bigint>(); // series are immutable
  const read = (fn: string, args: any[]) => twice(async () => scValToNative(await simulateRaw(market, fn, args, source)));
  const balances = new Map<string, { at: number; v: Promise<bigint> }>();
  const balance = (maker: string, token: string) => {
    const k = `${maker} ${token}`, hit = balances.get(k);
    if (hit && Date.now() - hit.at < 5_000) return hit.v;
    if (balances.size > 500) balances.clear();
    const v = read("maker_balance", [new Address(maker).toScVal(), new Address(token).toScVal()]).then((x) => BigInt(x));
    v.catch(() => balances.delete(k));
    balances.set(k, { at: Date.now(), v });
    return v;
  };
  return async (m: Maker, res: RfqResponse): Promise<string | null> => {
    const q = res.quote;
    const strike = async (id: number) => {
      if (!strikes.has(id)) strikes.set(id, BigInt((await read("series", [nativeToScVal(id, { type: "u32" })])).strike));
      return strikes.get(id)!;
    };
    // only a covered call takes XLM
    const xlmNeeded = q.instrument.type === "CoveredCall";
    const [usdc, xlm, legs] = await Promise.all([balance(m.address, tokens.usdc), xlmNeeded ? balance(m.address, tokens.xlm) : 0n, Promise.all(q.instrument.legs.map(strike))]);
    return vaultShortfall(q, legs, { usdc, xlm });
  };
}
