// Public gateway: one HTTPS entry point for the front end.
//
//   GET  /api/status                     aggregated health, last settlement, next expiry, makers online, fund runway
//   GET  /api/indexer/<path>             read API of the indexer (docs/api.md), GET only
//   GET  /api/makers                     registry + live health of each maker
//   GET  /api/makers/:id/<health|book|model|surface>
//   POST /api/rfq                        ask every maker, verify every quote against its on-chain key, rank
//   GET  /api/calibration[?full=1]       pricing calibration report (docs/calibration.md), refreshed every 6 h
//   GET  /api/rfqs[?since=&limit=]       every RFQ the gateway ran and each maker's answer (takers pseudonymised)
//   POST /api/fill/prepare               build fill_rfq for a verified quote, return the auth entries to sign
//   POST /api/relay                      submit a user-signed market / smart-account call, or deploy a passkey account (Channels, gasless)
//   POST /api/tx/prepare                 classic wallets: a market call as a full transaction, source = the wallet
//   POST /api/tx/submit                  classic wallets: submit that transaction (or the USDC trustline) once signed
//   POST /api/faucet                     20 XLM + 100 test USDC per address per 24 h (daily cap)
//   POST /api/faucet/trustline           the unsigned USDC changeTrust transaction for a G... wallet
//   /api/hosted/*                        a maker of your own in one sentence (hosted.ts)
//   POST /api/agent/intent               sentence → policy (LLM), via the agent
//   GET  /api/agent/policies[/:id[/decisions]]
//   POST /api/agent/policies/:id/<activate|cancel>   (cancel: only once the owner removed the rule on-chain)
//
// Keys never reach the browser: the Channels API key and the fallback fee
// payer live here; the agent's write endpoints only accept this gateway
// (INTERNAL_TOKEN). Every route is rate limited (limits.ts), bodies are capped,
// and CORS only answers the allowed origins.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Address, FeeBumpTransaction, StrKey, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { FaucetError, type Faucet } from "./faucet.ts";
import { toRecord, type RfqLog } from "./rfqlog.ts";
import { MIN_SIZE, parseRfq } from "../../shared/src/rfq.ts";
import { SAK } from "../../shared/src/smartaccount.ts";
import { HOSTED_LABEL } from "../../shared/src/hosted.ts";
import type { HostedApi } from "./hosted.ts";
import { SharedReads, sharedKey } from "./cache.ts";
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
  /** how long a shared read is served from memory (default 4 s, 0 = never) */
  sharedReadMs?: number;
  allowedOrigins?: string;
  /** smart-account functions the relay accepts (owner-signed rule management) */
  accountFns: string[];
  /** the Blend pool the loan guard works on: a passkey account may post, borrow and repay there, gasless */
  loanPool?: string;
  /** market functions the relay accepts */
  marketFns: string[];
  /** classic USDC asset the trustline helper and /api/tx/submit accept ("USDC:G...") */
  usdcAsset?: string;
  networkPassphrase?: string;
}

export const DEFAULT_ACCOUNT_FNS = ["add_context_rule", "remove_context_rule", "update_context_rule_valid_until", "update_context_rule_name", "add_policy", "remove_policy", "add_signer", "remove_signer"];
// option tokens: the holder redeems its own LONG/SHORT (redeem_for is the keeper's, it pays its own fees);
// join_as_maker only for makers we host (checkJoin). tokenize_position is permissionless and turns a claimable position into tokens before expiry
export const DEFAULT_MARKET_FNS = ["fill_rfq", "claim", "claim_to", "redeem_long", "redeem_short", "redeem_pair", "tokenize_position", "maker_deposit", "maker_withdraw", "join_as_maker", "leave_as_maker"];

/** Chain and maker I/O, injected so tests can run without a network. */
export interface Deps {
  fetch: typeof fetch;
  rfq(req: any): Promise<any>;
  /** are these series listed and not expired? rejects when nobody can tell */
  seriesLive?(legs: number[]): Promise<boolean>;
  /** the asset of a listed series, once seriesLive has answered */
  seriesAsset?(leg: number): "XLM" | "BTC" | undefined;
  prepareFill(body: any): Promise<any>;
  relay(func: string, auth: string[], invocation: { contract: string; fn: string }): Promise<any>;
  /** deploy a passkey smart account (createContractV2 of the Smart Account Kit WASM), gasless */
  relayDeploy?(func: string, auth: string[]): Promise<any>;
  makers(): Promise<{ id: string; name: string; address: string; rfq_url: string; enabled?: boolean }[]>;
  /** self-registered makers (join_as_maker) with the aggregator's view of their health; main.ts asks their /health through the guarded fetch */
  hosted?: HostedApi;
  openMakers?(): Promise<{ id: string; name: string; address: string; rfq_url: string; hosted?: boolean; ours?: boolean; online: boolean; last_ok_at: string | null; failures: number; cooling_down_until: string | null; last_error: string | null }[]>;
  runway(): Promise<any> | any;
  /** classic wallets: simulate + assemble a market call with the wallet as transaction source */
  prepareTx?(source: string, func: string): Promise<any>;
  /** submit a signed transaction that checkSubmit accepted */
  submitTx?(tx: Transaction): Promise<any>;
  faucet?: Faucet;
  rfqLog?: RfqLog;
  /** latest calibration report (null while the first computation runs) */
  calibration?(): { full: any; compact: any } | null;
  trustlineXdr?(address: string): Promise<string>;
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

const INDEXER_PATHS = new Set(["health", "series", "expiries", "positions", "settlements", "stats", "makers", "custodians", "quoter", "tokens", "exits", "redemptions"]);
const STARTED_AT = new Date().toISOString(); // tells a new version from the one it replaces (scripts/aiven.ts)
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

/** Is this host function the deployment of a passkey smart account (the audited OZ account WASM, nothing else)? */
export function isAccountDeploy(funcB64: string, wasmHash = SAK.accountWasmHash): boolean {
  let hf: any;
  try {
    hf = xdr.HostFunction.fromXDR(funcB64, "base64");
  } catch {
    return false;
  }
  if (hf.type !== "hostFunctionTypeCreateContractV2") return false;
  const ex = hf.createContractV2?.executable;
  const h = ex?.type === "contractExecutableWasm" ? ex.wasmHash : null;
  return !!h && Buffer.from(h.value ?? h).toString("hex") === wasmHash;
}

/** Decode a base64 HostFunction and check it is a call the relay accepts. */
export function checkRelay(funcB64: string, cfg: Pick<GatewayConfig, "market" | "marketFns" | "accountFns" | "loanPool">): { contract: string; fn: string } {
  const { contract, fn } = decodeInvocation(funcB64);
  if (cfg.loanPool && contract === cfg.loanPool) {
    if (fn !== "submit") throw new HttpError(403, { error: "not_allowed", detail: `pool.${fn} is not relayed` });
  } else if (contract === cfg.market) {
    if (!cfg.marketFns.includes(fn)) throw new HttpError(403, { error: "not_allowed", detail: `market.${fn} is not relayed` });
  } else if (!contract.startsWith("C") || !cfg.accountFns.includes(fn)) {
    throw new HttpError(403, { error: "not_allowed", detail: `only market (${cfg.marketFns.join(", ")}) and smart-account rule management (${cfg.accountFns.join(", ")}) are relayed` });
  }
  return { contract, fn };
}

/**
 * A signed transaction from a classic wallet: exactly one operation, either a
 * relayable market call (same allow-list as /api/relay) or a USDC trustline
 * for the transaction's own source. Fee bumps and anything else are refused.
 */
export function checkSubmit(txB64: string, cfg: Pick<GatewayConfig, "market" | "marketFns" | "usdcAsset" | "networkPassphrase">): { tx: Transaction; kind: "market_call" | "usdc_trustline"; fn?: string } {
  let tx: any;
  try {
    tx = TransactionBuilder.fromXDR(txB64, cfg.networkPassphrase ?? "Test SDF Network ; September 2015");
  } catch {
    throw new HttpError(400, { error: "bad_xdr", detail: "xdr must be a base64 TransactionEnvelope" });
  }
  if (tx instanceof FeeBumpTransaction || !Array.isArray(tx.operations)) throw new HttpError(403, { error: "not_allowed", detail: "fee-bump transactions are not accepted" });
  if (tx.operations.length !== 1) throw new HttpError(403, { error: "not_allowed", detail: "exactly one operation" });
  if (!tx.signatures?.length) throw new HttpError(400, { error: "unsigned", detail: "sign the transaction with the wallet first" });
  const op = tx.operations[0];
  if (op.source && op.source !== tx.source) throw new HttpError(403, { error: "not_allowed", detail: "the operation must act for the transaction source" });
  if (op.type === "changeTrust") {
    const a = op.line;
    const code = a?.code ?? a?.getCode?.();
    const issuer = a?.issuer ?? a?.getIssuer?.();
    if (!cfg.usdcAsset || `${code}:${issuer}` !== cfg.usdcAsset) throw new HttpError(403, { error: "not_allowed", detail: `only a trustline to ${cfg.usdcAsset}` });
    return { tx, kind: "usdc_trustline" };
  }
  if (op.type === "invokeHostFunction") {
    const { fn } = checkRelay(op.func.toXDR("base64"), { market: cfg.market, marketFns: cfg.marketFns, accountFns: [] });
    return { tx, kind: "market_call", fn };
  }
  throw new HttpError(403, { error: "not_allowed", detail: `operation ${op.type} is not accepted` });
}

export function createGateway(cfg: GatewayConfig, deps: Deps) {
  const limiter = new RateLimiter(cfg.limits ?? DEFAULT_LIMITS, () => deps.now());
  const allowed = originMatcher(cfg.allowedOrigins);
  const internal: Record<string, string> = cfg.internalToken ? { "x-ombrelle-internal": cfg.internalToken } : {};

  const shared = new SharedReads<{ status: number; body: unknown }>(cfg.sharedReadMs ?? 4000, () => deps.now());

  const limit = (cls: string, ip: string) => {
    const wait = limiter.take(cls, ip);
    if (wait !== null) throw new HttpError(429, { error: "rate_limited", retry_after_s: wait }, { "retry-after": String(wait) });
  };

  /** We pay for a join only when it names a maker we host: anyone else's program registers with its own account. */
  async function checkJoin(funcB64: string, fn?: string) {
    if (fn !== "join_as_maker") return;
    if (!deps.hosted || !(await deps.hosted.joinIsHosted(decodeInvocation(funcB64).args)))
      throw new HttpError(403, { error: "not_allowed", detail: "join_as_maker is relayed only for makers hosted by Ombrelle (POST /api/hosted/makers). To join with your own program, send it from your account: docs/MAKERS.md" });
  }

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
    if (method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) return { status: 200, body: { ok: true, svc: "gateway", started_at: STARTED_AT } };
    if (parts[0] !== "api") throw new HttpError(404, { error: "not_found", see: "/api/status" });
    const [, area, ...rest] = parts;

    if (method === "GET") {
      limit("read", ip);
      return shared.get(sharedKey(url), () => read(area, rest, url));
    }

    if (method === "POST") {
      const origin = req.headers.origin;
      if (origin && !allowed(origin)) throw new HttpError(403, { error: "origin_not_allowed" });
      if (area === "rfq") {
        limit("rfq", ip);
        const b = await readBody(req, cfg.maxBody);
        const rq = parseRfq(b);
        if (typeof rq === "string") throw new HttpError(400, { error: "bad_request", detail: rq });
        if (deps.seriesLive && !(await deps.seriesLive(rq.instrument.legs).catch(() => true)))
          throw new HttpError(400, { error: "unknown_series", detail: "This option isn't listed, or it has expired." });
        const asset = deps.seriesAsset?.(rq.instrument.legs[0]);
        if (asset && Number(rq.size) < MIN_SIZE[asset]) throw new HttpError(400, { error: "size_too_small", detail: `The smallest option is ${MIN_SIZE[asset]} ${asset}.` });
        const res = await deps.rfq(rq);
        if (deps.rfqLog) await deps.rfqLog.add(toRecord(rq, res, Math.floor(deps.now() / 1000))).catch((e) => deps.log("rfq_log_failed", { error: String(e?.message ?? e).slice(0, 200) }));
        return { status: 200, body: res };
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
        if (deps.relayDeploy && isAccountDeploy(b.func)) {
          deps.log("relay_deploy", { ip });
          return { status: 200, body: { success: true, ...(await deps.relayDeploy(b.func, b.auth)) } };
        }
        const inv = checkRelay(b.func, cfg);
        await checkJoin(b.func, inv.fn);
        deps.log("relay", { ip, contract: inv.contract, fn: inv.fn });
        return { status: 200, body: { success: true, ...(await deps.relay(b.func, b.auth, inv)) } }; // `success` = the Smart Account Kit relayer shape
      }
      if (area === "tx" && rest[0] === "prepare" && rest.length === 1) {
        limit("write", ip);
        const b = await readBody(req, cfg.maxBody);
        if (typeof b.source !== "string" || !StrKey.isValidEd25519PublicKey(b.source) || typeof b.func !== "string")
          throw new HttpError(400, { error: "bad_request", detail: "{ source: G... wallet address, func: base64 HostFunction (from /api/fill/prepare) }" });
        const inv = checkRelay(b.func, { market: cfg.market, marketFns: cfg.marketFns, accountFns: [] });
        await checkJoin(b.func, inv.fn);
        if (!deps.prepareTx) throw new HttpError(404, { error: "not_found" });
        deps.log("tx_prepare", { ip, fn: inv.fn });
        return { status: 200, body: await deps.prepareTx(b.source, b.func) };
      }
      if (area === "tx" && rest[0] === "submit" && rest.length === 1) {
        limit("relay", ip);
        const b = await readBody(req, cfg.maxBody);
        if (typeof b.xdr !== "string") throw new HttpError(400, { error: "bad_request", detail: "{ xdr: signed base64 TransactionEnvelope }" });
        const c = checkSubmit(b.xdr, cfg);
        if (c.fn === "join_as_maker") await checkJoin((c.tx.operations[0] as any).func.toXDR("base64"), c.fn);
        if (!deps.submitTx) throw new HttpError(404, { error: "not_found" });
        deps.log("tx_submit", { ip, kind: c.kind, fn: c.fn });
        return { status: 200, body: { kind: c.kind, ...(await deps.submitTx(c.tx)) } };
      }
      if (area === "faucet" && rest.length <= 1) {
        const b = await readBody(req, cfg.maxBody);
        if (typeof b.address !== "string") throw new HttpError(400, { error: "bad_request", detail: "{ address: G... or C... }" });
        if (rest[0] === "trustline") {
          limit("write", ip);
          if (!StrKey.isValidEd25519PublicKey(b.address)) throw new HttpError(400, { error: "bad_address", detail: "trustlines are for G... accounts; smart accounts need none" });
          if (!deps.trustlineXdr) throw new HttpError(404, { error: "not_found" });
          return { status: 200, body: { xdr: await deps.trustlineXdr(b.address), asset: cfg.usdcAsset, next: "sign with the wallet, then POST /api/tx/submit { xdr }" } };
        }
        if (rest.length === 1) throw new HttpError(404, { error: "not_found" });
        limit("faucet", ip);
        if (!deps.faucet) throw new HttpError(404, { error: "not_found" });
        try {
          const out = await deps.faucet.claim(b.address, ip);
          deps.log("faucet", { ip, address: b.address, complete: out.complete });
          return { status: 200, body: out };
        } catch (e) {
          if (e instanceof FaucetError) throw new HttpError(e.status, e.body);
          throw e;
        }
      }
      if (area === "hosted" && rest.length === 1 && deps.hosted) {
        const action = rest[0];
        if (!["intent", "preview", "makers", "prepare", "quote", "grant"].includes(action)) throw new HttpError(404, { error: "not_found" });
        limit(action === "intent" ? "intent" : action === "grant" ? "grant" : "hosted", ip);
        if (action === "intent") limit("intentDay", "all");
        const b = await readBody(req, cfg.maxBody);
        if (action === "intent") return deps.hosted.intent(b);
        const out = await (action === "preview" ? deps.hosted.preview(b) : action === "makers" ? deps.hosted.create(b) : action === "prepare" ? deps.hosted.prepare(b) : action === "quote" ? deps.hosted.quote(b) : deps.hosted.grant(b));
        deps.log("hosted", { ip, action, owner: b.owner });
        return { status: 200, body: out };
      }
      if (area === "agent") {
        if (rest[0] === "intent" && rest.length === 1) {
          limit("intent", ip);
          limit("intentDay", "all");
          const b = await readBody(req, cfg.maxBody);
          return upstream(cfg.agentUrl, "/intent", { method: "POST", headers: { "content-type": "application/json", ...internal }, body: json(b) });
        }
        // pause/resume are the operator's (agent API with the internal token): a policy id is public, so anyone
        // could switch someone else's policy off. cancel is accepted by the agent only once the owner removed the rule.
        if (rest[0] === "guards" && rest.length === 1) {
          limit("write", ip);
          const b = await readBody(req, cfg.maxBody); // { account, rule }: the agent reads the rest from the chain
          return upstream(cfg.agentUrl, "/guards", { method: "POST", headers: { "content-type": "application/json", ...internal }, body: json(b) });
        }
        if (rest[0] === "policies" && rest.length === 3 && ["activate", "cancel"].includes(rest[2])) {
          limit("write", ip);
          const b: any = await readBody(req, cfg.maxBody); // activate: { rules } = the context rules the owner just signed
          // the demo account has standing rules, so its drafts need no signature: only its operator turns them on, not
          // any visitor with a sentence of his own
          if (rest[2] === "activate" && !b?.rules) throw new HttpError(403, { error: "rules_required", detail: "Send the ids of the rules the account's owner signed." });
          return upstream(cfg.agentUrl, `/policies/${encodeURIComponent(rest[1])}/${rest[2]}`, { method: "POST", headers: { "content-type": "application/json", ...internal }, body: json(b) });
        }
      }
      throw new HttpError(404, { error: "not_found" });
    }
    throw new HttpError(405, { error: "method_not_allowed" });
  }

  async function read(area: string | undefined, rest: string[], url: URL): Promise<{ status: number; body: unknown }> {
    if (area === "status") return { status: 200, body: await status() };
    if (area === "indexer" && INDEXER_PATHS.has(rest[0] ?? "")) return upstream(cfg.indexerUrl, "/" + rest.map(encodeURIComponent).join("/") + url.search);
    if (area === "calibration" && rest.length === 0) {
      const c = deps.calibration?.();
      if (!c) return { status: 200, body: { pending: true, note: "first computation running (every 6 h)" } };
      return { status: 200, body: url.searchParams.get("full") === "1" ? c.full : c.compact };
    }
    if (area === "rfqs" && rest.length === 0) {
      if (!deps.rfqLog) throw new HttpError(404, { error: "not_found" });
      const since = Number(url.searchParams.get("since") ?? 0);
      const lim = Math.min(5000, Math.max(1, Number(url.searchParams.get("limit") ?? 1000)));
      if (!Number.isFinite(since) || !Number.isFinite(lim)) throw new HttpError(400, { error: "bad_request", detail: "since (unix seconds), limit (≤ 5000)" });
      return { status: 200, body: { rfqs: await deps.rfqLog.since(since, lim) } };
    }
    if (area === "hosted" && rest[0] === "makers" && rest.length === 2 && deps.hosted) return { status: 200, body: await deps.hosted.status(rest[1]) };
    if (area === "makers" && rest.length === 0) return { status: 200, body: { makers: await makersStatus() } };
    if (area === "makers" && rest.length === 2 && MAKER_PATHS.has(rest[1])) {
      const base = cfg.makerUrls[rest[0]];
      if (!base) throw new HttpError(404, { error: "unknown_maker" });
      return upstream(base, `/${rest[1]}${url.search}`);
    }
    if (area === "agent" && rest[0] === "guards" && rest.length === 1) return upstream(cfg.agentUrl, "/guards" + url.search, { headers: internal });
    if (area === "agent" && rest[0] === "policies" && rest.length <= 3 && (rest.length < 3 || rest[2] === "decisions"))
      return upstream(cfg.agentUrl, "/" + rest.map(encodeURIComponent).join("/") + url.search, { headers: internal });
    throw new HttpError(404, { error: "not_found" });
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
        return { id: m.id, name: m.name, address: m.address, enabled: m.enabled !== false, online: h.ok, degraded: d.degraded ?? null, latency_ms: h.latency_ms, error: h.error ?? null, self_registered: false };
      }),
    ).then(async (team) => {
      const open = (await deps.openMakers?.().catch(() => [])) ?? [];
      return [
        ...team,
        ...open.map((m) => ({
          id: m.id, name: m.name, address: m.address, enabled: true, online: m.online, degraded: null, latency_ms: null, error: m.last_error,
          self_registered: true, hosted: !!m.hosted, ours: !!m.ours, label: m.hosted ? HOSTED_LABEL : null, rfq_url: m.rfq_url, last_ok_at: m.last_ok_at, failures: m.failures, cooling_down_until: m.cooling_down_until,
        })),
      ];
    });
  }
  /** Contract code + instance TTLs as the keeper last measured them (DECISIONS E12). */
  function lifetimeView(l: any) {
    if (!l) return null;
    return {
      checked_at: new Date(l.checked_at * 1000).toISOString(),
      keep_until: new Date(l.keep_until * 1000).toISOString(),
      keeper_balance_xlm: l.balance_xlm,
      rent_per_day_xlm: l.rent_per_day_xlm,
      runway_days: l.runway_days,
      to_keep_until_xlm: l.to_keep_until_xlm,
      contracts: (l.targets ?? []).map((t: any) => ({
        label: t.label, id: t.id, days_left: t.days_left, next_step_days: t.next_step_days, next_step_cost_xlm: t.next_step_cost_xlm,
        rent_per_day_xlm: t.rent_per_day_xlm, done: t.done, last_extension_tx: t.last_extension?.tx ?? null, alert: t.alert ?? null,
      })),
    };
  }
  /** below this the gateway can't sponsor fees for long (a classic-wallet fill costs ~0.5-5 XLM) */
  const MIN_FEE_PAYER_XLM = 100;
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
    // makers_online counts the team's makers; self-registered ones are reported apart and never make status fail
    const enabled = makers.filter((m) => m.enabled && !m.self_registered);
    const open = makers.filter((m) => m.self_registered && !(m as any).hosted);
    // owners' makers that run on our server: neither ours nor independent. Our own test accounts are left out
    const hosted = makers.filter((m) => (m as any).hosted && !(m as any).ours);
    // `ok` answers one question: can a judge trade right now? Runway and the keeper/agent are reported apart.
    // Data that could not be read is "unknown", never an empty list or null.
    const read = (r: { status: number; body: any } | null, key: string): any[] | "unknown" =>
      r && r.status === 200 && Array.isArray(r.body?.[key]) ? r.body[key] : "unknown";
    const settlements = read(last as any, "settlements");
    const expiries = read(exp as any, "expiries");
    const rw: any = runway;
    const gwRow = Array.isArray(rw?.rows) ? rw.rows.find((r: any) => r.kind === "fee_payer" && r.id === "gateway") : undefined;
    const checks = {
      indexer: indexer.ok,
      maker_online: enabled.some((m) => m.online),
      live_series: expiries === "unknown" ? ("unknown" as const) : expiries.length > 0,
      // the gateway sponsors classic-wallet fees and backs up Channels
      fee_payer: gwRow && typeof gwRow.balance === "number" ? gwRow.balance >= MIN_FEE_PAYER_XLM : ("unknown" as const),
    };
    const body = {
      ok: checks.indexer && checks.maker_online && checks.live_series === true && checks.fee_payer !== false,
      checks,
      services_ok: indexer.ok && keeper.ok && agent.ok,
      time: new Date(now).toISOString(),
      services: {
        gateway: { ok: true },
        indexer: { ...strip(indexer), latest_ledger: (indexer.detail as any)?.latest_ledger, store: (indexer.detail as any)?.store, last_ingest: (indexer.detail as any)?.last_ingest },
        keeper: { ...strip(keeper), last_tick_age_s: (keeper.detail as any)?.last_tick_age_s },
        agent: { ...strip(agent), active_policies: (agent.detail as any)?.active_policies, last_cycle: (agent.detail as any)?.last_cycle },
      },
      makers_online: `${enabled.filter((m) => m.online).length}/${enabled.length}`,
      open_makers: { listed: open.length, online: open.filter((m) => m.online).length },
      hosted_makers: { listed: hosted.length, online: hosted.filter((m) => m.online).length },
      makers,
      last_settlement: settlements === "unknown" ? "unknown" : (settlements[0] ?? null),
      next_expiry: expiries === "unknown" ? "unknown" : (expiries[0] ?? null),
      runway,
      lifetime: lifetimeView((keeper.detail as any)?.lifetime),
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
