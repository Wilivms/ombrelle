// Public gateway: one HTTPS entry point for the front end.
//
//   GET  /api/status                     aggregated health, last settlement, next expiry, makers online, fund runway
//   GET  /api/indexer/<path>             read API of the indexer (docs/api.md), GET only
//   GET  /api/makers                     registry + live health of each maker
//   GET  /api/makers/:id/<health|book|model|surface>
//   POST /api/rfq                        ask every maker, verify every quote against its on-chain key, rank
//   POST /api/fill/prepare               build fill_rfq for a verified quote, return the auth entries to sign
//   POST /api/relay                      submit a user-signed market / smart-account call (Channels, gasless)
//   POST /api/agent/intent               sentence → policy (LLM), via the agent
//   GET  /api/agent/policies[/:id[/decisions]]
//   POST /api/agent/policies/:id/<activate|pause|cancel>
//
// Keys never reach the browser: the Channels API key and the fallback fee
// payer live here; the agent's write endpoints only accept this gateway
// (INTERNAL_TOKEN). Every route is rate limited per IP, bodies are capped,
// and CORS only answers the allowed origins.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Address, xdr } from "@stellar/stellar-sdk";
import { clientIp, DEFAULT_LIMITS, originMatcher, RateLimiter, type Bucket } from "./limits.ts";

export interface GatewayConfig {
  indexerUrl: string;
  agentUrl: string;
  keeperUrl?: string;
  makerUrls: Record<string, string>; // id -> base URL
  internalToken?: string;
  market: string;
  maxBody: number;
  trustProxy: boolean;
  limits?: Record<string, Bucket>;
  allowedOrigins?: string;
  /** smart-account functions the relay accepts (owner-signed rule management) */
  accountFns: string[];
  /** market functions the relay accepts */
  marketFns: string[];
}

export const DEFAULT_ACCOUNT_FNS = ["add_context_rule", "remove_context_rule", "update_context_rule_valid_until", "update_context_rule_name", "add_policy", "remove_policy", "add_signer", "remove_signer"];
export const DEFAULT_MARKET_FNS = ["fill_rfq", "claim", "claim_to"];

/** Chain and maker I/O, injected so tests can run without a network. */
export interface Deps {
  fetch: typeof fetch;
  rfq(req: any): Promise<any>;
  prepareFill(body: any): Promise<any>;
  relay(func: string, auth: string[], invocation: { contract: string; fn: string }): Promise<any>;
  makers(): Promise<{ id: string; name: string; address: string; rfq_url: string; enabled?: boolean }[]>;
  runway(): Promise<any> | any;
  now(): number;
  log(event: string, fields: Record<string, unknown>): void;
}

export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, string>;
  constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

const INDEXER_PATHS = new Set(["health", "series", "expiries", "positions", "settlements", "stats", "makers", "custodians", "quoter"]);
const MAKER_PATHS = new Set(["health", "book", "model", "surface"]);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

async function readBody(req: IncomingMessage, max: number): Promise<any> {
  const len = Number(req.headers["content-length"] ?? 0);
  if (len > max) throw new HttpError(413, { error: "body_too_large", max_bytes: max });
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, { error: "body_too_large", max_bytes: max });
    chunks.push(Buffer.from(c));
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "bad_json" });
  }
}

/** Decode a base64 HostFunction that must be a contract invocation (400 otherwise).
 *  stellar-sdk 17 decodes unions as tagged objects ({type, invokeContract}); older
 *  versions as js-xdr unions with switch()/accessors. Both are accepted. */
export function decodeInvocation(funcB64: string): { contract: string; fn: string; args: xdr.ScVal[] } {
  let hf: any;
  try {
    hf = xdr.HostFunction.fromXDR(funcB64, "base64");
  } catch {
    throw new HttpError(400, { error: "bad_func", detail: "func must be a base64 XDR HostFunction" });
  }
  const type = typeof hf?.switch === "function" ? hf.switch().name : hf?.type;
  if (type !== "hostFunctionTypeInvokeContract") throw new HttpError(403, { error: "not_allowed", detail: "only contract invocations are relayed" });
  const get = (o: any, k: string) => (typeof o?.[k] === "function" ? o[k]() : o?.[k]);
  const ic = get(hf, "invokeContract");
  try {
    const name = get(ic, "functionName");
    return {
      contract: Address.fromScAddress(get(ic, "contractAddress")).toString(),
      fn: typeof name === "string" ? name : name.toString(),
      args: get(ic, "args") ?? [],
    };
  } catch {
    throw new HttpError(400, { error: "bad_func", detail: "cannot read the invoked contract" });
  }
}

/** Decode a base64 HostFunction and check it is a call the relay accepts. */
export function checkRelay(funcB64: string, cfg: Pick<GatewayConfig, "market" | "marketFns" | "accountFns">): { contract: string; fn: string } {
  const { contract, fn } = decodeInvocation(funcB64);
  if (contract === cfg.market) {
    if (!cfg.marketFns.includes(fn)) throw new HttpError(403, { error: "not_allowed", detail: `market.${fn} is not relayed` });
  } else if (!contract.startsWith("C") || !cfg.accountFns.includes(fn)) {
    throw new HttpError(403, { error: "not_allowed", detail: `only market (${cfg.marketFns.join(", ")}) and smart-account rule management (${cfg.accountFns.join(", ")}) are relayed` });
  }
  return { contract, fn };
}

export function createGateway(cfg: GatewayConfig, deps: Deps) {
  const limiter = new RateLimiter(cfg.limits ?? DEFAULT_LIMITS, () => deps.now());
  const allowed = originMatcher(cfg.allowedOrigins);
  const internal: Record<string, string> = cfg.internalToken ? { "x-ombrelle-internal": cfg.internalToken } : {};

  const limit = (cls: string, ip: string) => {
    const wait = limiter.take(cls, ip);
    if (wait !== null) throw new HttpError(429, { error: "rate_limited", retry_after_s: wait }, { "retry-after": String(wait) });
  };

  async function upstream(base: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    const r = await deps.fetch(base.replace(/\/+$/, "") + path, { ...init, signal: AbortSignal.timeout(init.method === "POST" ? 60_000 : 10_000) });
    const text = await r.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: "upstream_not_json", status: r.status };
    }
    return { status: r.status, body };
  }

  async function route(req: IncomingMessage, url: URL, ip: string): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const method = req.method ?? "GET";
    const parts = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
    if (method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) return { status: 200, body: { ok: true, svc: "gateway" } };
    if (parts[0] !== "api") throw new HttpError(404, { error: "not_found", see: "/api/status" });
    const [, area, ...rest] = parts;

    if (method === "GET") {
      limit("read", ip);
      if (area === "status") return { status: 200, body: await status() };
      if (area === "indexer" && INDEXER_PATHS.has(rest[0] ?? "")) return upstream(cfg.indexerUrl, "/" + rest.map(encodeURIComponent).join("/") + url.search);
      if (area === "makers" && rest.length === 0) return { status: 200, body: { makers: await makersStatus() } };
      if (area === "makers" && rest.length === 2 && MAKER_PATHS.has(rest[1])) {
        const base = cfg.makerUrls[rest[0]];
        if (!base) throw new HttpError(404, { error: "unknown_maker" });
        return upstream(base, `/${rest[1]}${url.search}`);
      }
      if (area === "agent" && rest[0] === "policies" && rest.length <= 3 && (rest.length < 3 || rest[2] === "decisions"))
        return upstream(cfg.agentUrl, "/" + rest.map(encodeURIComponent).join("/") + url.search, { headers: internal });
      throw new HttpError(404, { error: "not_found" });
    }

    if (method === "POST") {
      const origin = req.headers.origin;
      if (origin && !allowed(origin)) throw new HttpError(403, { error: "origin_not_allowed" });
      if (area === "rfq") {
        limit("rfq", ip);
        const b = await readBody(req, cfg.maxBody);
        if (!b?.instrument?.type || !Array.isArray(b.instrument.legs) || !["buy", "sell"].includes(b.side) || !(Number(b.size) > 0))
          throw new HttpError(400, { error: "bad_request", detail: "{ instrument: { type, legs }, side: buy|sell, size, taker? }" });
        return { status: 200, body: await deps.rfq({ instrument: b.instrument, side: b.side, size: String(b.size), taker: b.taker ?? null }) };
      }
      if (area === "fill" && rest[0] === "prepare") {
        limit("write", ip);
        return { status: 200, body: await deps.prepareFill(await readBody(req, cfg.maxBody)) };
      }
      if (area === "relay") {
        limit("relay", ip);
        const b = await readBody(req, cfg.maxBody);
        if (typeof b.func !== "string" || !Array.isArray(b.auth) || b.auth.some((a: unknown) => typeof a !== "string") || b.auth.length > 8)
          throw new HttpError(400, { error: "bad_request", detail: "{ func: base64 HostFunction, auth: base64 SorobanAuthorizationEntry[] }" });
        const inv = checkRelay(b.func, cfg);
        deps.log("relay", { ip, contract: inv.contract, fn: inv.fn });
        return { status: 200, body: await deps.relay(b.func, b.auth, inv) };
      }
      if (area === "agent") {
        if (rest[0] === "intent" && rest.length === 1) {
          limit("intent", ip);
          const b = await readBody(req, cfg.maxBody);
          return upstream(cfg.agentUrl, "/intent", { method: "POST", headers: { "content-type": "application/json", ...internal }, body: json(b) });
        }
        if (rest[0] === "policies" && rest.length === 3 && ["activate", "pause", "cancel"].includes(rest[2])) {
          limit("write", ip);
          return upstream(cfg.agentUrl, `/policies/${encodeURIComponent(rest[1])}/${rest[2]}`, { method: "POST", headers: internal });
        }
      }
      throw new HttpError(404, { error: "not_found" });
    }
    throw new HttpError(405, { error: "method_not_allowed" });
  }

  // ----------------------------------------------------------- /api/status
  let cache: { at: number; body: any } | null = null;
  async function health(base: string | undefined, path = "/health") {
    if (!base) return { ok: false, error: "not configured" };
    const t0 = Date.now();
    try {
      const r = await upstream(base, path);
      const b: any = r.body ?? {};
      return { ok: r.status === 200 && b.ok !== false, http: r.status, latency_ms: Date.now() - t0, detail: b };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 120), latency_ms: Date.now() - t0 };
    }
  }
  async function makersStatus() {
    const ms = await deps.makers();
    return Promise.all(
      ms.map(async (m) => {
        const h = await health(cfg.makerUrls[m.id]);
        const d: any = h.detail ?? {};
        return { id: m.id, name: m.name, address: m.address, enabled: m.enabled !== false, online: h.ok, degraded: d.degraded ?? null, latency_ms: h.latency_ms, error: h.error ?? null };
      }),
    );
  }
  async function status() {
    const now = deps.now();
    if (cache && now - cache.at < 15_000) return cache.body;
    const [indexer, keeper, agent, makers, last, exp, runway] = await Promise.all([
      health(cfg.indexerUrl),
      health(cfg.keeperUrl),
      health(cfg.agentUrl),
      makersStatus(),
      upstream(cfg.indexerUrl, "/settlements?limit=1").catch(() => null),
      upstream(cfg.indexerUrl, "/expiries").catch(() => null),
      Promise.resolve(deps.runway()).catch((e) => ({ error: String(e?.message ?? e).slice(0, 200) })),
    ]);
    const strip = (h: any) => ({ ok: h.ok, http: h.http, latency_ms: h.latency_ms, error: h.error });
    const enabled = makers.filter((m) => m.enabled);
    const body = {
      ok: indexer.ok && keeper.ok && agent.ok && enabled.some((m) => m.online) && (runway as any)?.ok !== false,
      time: new Date(now).toISOString(),
      services: {
        gateway: { ok: true },
        indexer: { ...strip(indexer), latest_ledger: (indexer.detail as any)?.latest_ledger, store: (indexer.detail as any)?.store, last_ingest: (indexer.detail as any)?.last_ingest },
        keeper: { ...strip(keeper), last_tick_age_s: (keeper.detail as any)?.last_tick_age_s },
        agent: { ...strip(agent), active_policies: (agent.detail as any)?.active_policies, last_cycle: (agent.detail as any)?.last_cycle },
      },
      makers_online: `${enabled.filter((m) => m.online).length}/${enabled.length}`,
      makers,
      last_settlement: (last?.body as any)?.settlements?.[0] ?? null,
      next_expiry: (exp?.body as any)?.expiries?.[0] ?? null,
      runway,
      market: cfg.market,
    };
    cache = { at: now, body };
    return body;
  }

  return async function handler(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://gateway");
    const origin = req.headers.origin;
    const headers: Record<string, string> = { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-store" };
    if (allowed(origin)) {
      headers["access-control-allow-origin"] = origin!;
      headers["vary"] = "Origin";
      headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
      headers["access-control-allow-headers"] = "content-type";
      headers["access-control-max-age"] = "600";
    }
    if (req.method === "OPTIONS") {
      res.writeHead(allowed(origin) ? 204 : 403, headers).end();
      return;
    }
    const ip = clientIp(req.headers["x-forwarded-for"], req.socket?.remoteAddress, cfg.trustProxy);
    let out: { status: number; body: unknown; headers?: Record<string, string> };
    try {
      out = await route(req, url, ip);
    } catch (e) {
      const st = (e as any)?.status;
      if (e instanceof HttpError) out = { status: e.status, body: e.body, headers: e.headers };
      else if ((e as any)?.name === "QuoteInvalid" || (e as any)?.problems) out = { status: 400, body: { error: "quote_invalid", problems: (e as any).problems } };
      else if (typeof st === "number" && st >= 400 && st < 500) out = { status: st, body: { error: "bad_request", detail: String((e as Error).message).slice(0, 200) } };
      else {
        deps.log("error", { path: url.pathname, error: String((e as Error)?.message ?? e).slice(0, 300) });
        out = { status: 502, body: { error: "upstream_error", detail: String((e as Error)?.message ?? e).slice(0, 200) } };
      }
    }
    res.writeHead(out.status, { ...headers, ...(out.headers ?? {}) }).end(json(out.body));
  };
}
