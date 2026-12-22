// Agent HTTP API (shapes documented in docs/api.md).
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Chain, Rules } from "./chainio.ts";
import { runPolicy } from "./executor.ts";
import type { IntentModel } from "./llm.ts";
import { coverageProblems, PolicyRejected, requiredLimits, validateDraft } from "./policy.ts";
import type { PolicyRecord, Store } from "./store.ts";

/** A draft whose account has no agent rules yet. */
const NO_RULES: Rules = { market: -1, usdc: -1, xlm: -1 };
/** Name the owner gives the market rule when signing (contract limit: 20 bytes). */
export const ruleNameFor = (policyId: string) => `omb-${policyId.slice(0, 8)}`;
const parseRules = (r: any): Rules => {
  const id = (v: unknown, optional = false) => {
    if (optional && (v === undefined || v === null || v === -1)) return -1;
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 4_294_967_295) throw new HttpError(400, { error: "rules must be context rule ids { market, usdc?, xlm? }" });
    return v as number;
  };
  return { market: id(r?.market), usdc: id(r?.usdc, true), xlm: id(r?.xlm, true) };
};

export interface Ctx {
  chain: Chain;
  store: Store;
  model: IntentModel;
  defaults: { account: string; rules: Rules };
  /** the agent's public key: the signer an owner puts in its rules */
  agentSigner?: string;
  onActivated?: () => void;
  startedAt: string;
  lastCycle: () => string | null;
}

export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

const view = (p: PolicyRecord) => ({
  id: p.id, account: p.account, status: p.status, sentence: p.sentence, message: p.message, model: p.model,
  strategy: p.policy.strategy, asset: p.policy.asset, size: p.policy.size.toFixed(7),
  put_strike_pct: p.policy.putStrikePct, call_strike_pct: p.policy.callStrikePct,
  start: p.policy.start, end: p.policy.end, end_iso: new Date(p.policy.end * 1000).toISOString(),
  max_premium_per_week: p.policy.maxPremiumPerWeek.toFixed(7),
  rules: p.rules, created_at: p.created_at, activated_at: p.activated_at, last_run_at: p.last_run_at,
});

/** Shared secret between the gateway and this service (constant-time compare). No token configured = local dev. */
export function internalOk(req: IncomingMessage, token = process.env.INTERNAL_TOKEN): boolean {
  if (!token) return true;
  const got = Buffer.from(String(req.headers["x-ombrelle-internal"] ?? ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readBody(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 16_384) throw new HttpError(413, { error: "body_too_large" });
  }
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    throw new HttpError(400, { error: "bad_json" });
  }
}

export async function handle(ctx: Ctx, method: string, url: URL, req: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);

  if (method === "GET" && path === "/health") {
    const active = ctx.store.list().filter((p) => p.status === "active").length;
    const ok = ctx.store.errors === 0;
    return {
      status: ok ? 200 : 503,
      body: { ok, started_at: ctx.startedAt, last_cycle: ctx.lastCycle(), active_policies: active, default_account: ctx.defaults.account, store: ctx.store.backend.kind, store_write_errors: ctx.store.errors },
    };
  }
  // writes (and the LLM call behind /intent) only from the gateway when INTERNAL_TOKEN is set:
  // the gateway applies rate limits, request size limits and CORS for the public
  if (method !== "GET" && !internalOk(req)) throw new HttpError(403, { error: "forbidden", detail: "write endpoints are served through the gateway (/api/agent/...)" });

  if (method === "POST" && path === "/intent") {
    const b = await readBody(req);
    if (typeof b.sentence !== "string" || !b.sentence.trim() || b.sentence.length > 500) throw new HttpError(400, { error: "sentence (1-500 chars) required" });
    const account: string = b.account ?? ctx.defaults.account;
    // only the demo account has standing rules; any other owner signs one per policy (activate { rules })
    const rules: Rules | undefined = (account === ctx.defaults.account ? ctx.defaults.rules : undefined);
    // no rules yet (a new account): the draft says what to install, activate { rules } then attaches them
    const now = ctx.chain.now();
    const [holdings, xlm, btc] = await Promise.all([ctx.chain.balances(account), ctx.chain.spot("XLM"), ctx.chain.spot("BTC")]);
    const today = new Date(now * 1000).toISOString().slice(0, 10);
    const { intent, model } = await ctx.model.parse(b.sentence, { today, holdings, spot: { XLM: xlm, BTC: btc } });
    if (intent.decision !== "policy" || !intent.policy) return { status: 200, body: { decision: intent.decision, message: intent.message, model } };
    let policy;
    try {
      policy = validateDraft(intent.policy, holdings, intent.policy.asset === "XLM" ? xlm : btc, now, b.sentence);
    } catch (e) {
      if (e instanceof PolicyRejected) return { status: 200, body: { decision: "invalid", message: intent.message, problems: e.problems, draft: intent.policy, model } };
      throw e;
    }
    const installed = rules ? await ctx.chain.installed(account, rules.market) : null;
    const rec = ctx.store.create({ account, rules: rules ?? NO_RULES, sentence: b.sentence, message: intent.message, model, draft: intent.policy, policy });
    return {
      status: 200,
      body: {
        decision: "policy", message: intent.message, model, policy: view(rec), draft: intent.policy,
        required_limits: requiredLimits(policy), installed_limits: installed, coverage_problems: installed ? coverageProblems(policy, installed) : ["the agent rules are not installed on this account yet"],
        agent_signer: ctx.agentSigner, rule_name: ruleNameFor(rec.id),
      },
    };
  }

  if (method === "GET" && path === "/policies") {
    return { status: 200, body: { policies: ctx.store.list(url.searchParams.get("account") ?? undefined).map(view) } };
  }

  if (parts[0] === "policies" && parts[1]) {
    const rec = ctx.store.get(parts[1]);
    if (!rec) throw new HttpError(404, { error: "not_found" });
    const action = parts[2];
    if (method === "GET" && !action) return { status: 200, body: { ...view(rec), decisions: ctx.store.decisions(rec.id, 20) } };
    if (method === "GET" && action === "decisions") return { status: 200, body: { decisions: ctx.store.decisions(rec.id, Number(url.searchParams.get("limit") ?? 200)) } };
    if (method === "POST" && action === "activate") {
      if (!["draft", "paused"].includes(rec.status)) throw new HttpError(409, { error: `policy is ${rec.status}` });
      const body = await readBody(req);
      if (body.rules !== undefined) {
        // only a draft can be bound to rules; what they allow is read back from chain below
        if (rec.status !== "draft") throw new HttpError(409, { error: "rules can only be set on a draft" });
        const rules = parseRules(body.rules);
        // the owner signed this rule for this policy: nobody else can point a policy at the account
        const want = ruleNameFor(rec.id);
        if ((await ctx.chain.ruleName(rec.account, rules.market)) !== want) throw new HttpError(409, { error: "rule_not_for_this_policy", detail: `the market rule must be named ${want}` });
        rec.rules = rules;
        ctx.store.update(rec.id, { rules: rec.rules });
      }
      if (rec.rules.market < 0) throw new HttpError(409, { error: "onchain_limits_missing", problems: ["no agent rule on this account"], required_limits: requiredLimits(rec.policy) });
      const installed = await ctx.chain.installed(rec.account, rec.rules.market);
      const problems = coverageProblems(rec.policy, installed);
      if (problems.length) throw new HttpError(409, { error: "onchain_limits_missing", problems, required_limits: requiredLimits(rec.policy) });
      ctx.store.update(rec.id, { status: "active", activated_at: rec.activated_at ?? new Date().toISOString() });
      ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "activated", reason: "on-chain limits cover the policy" });
      ctx.onActivated?.(); // run now, not at the next 5 min cycle
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && (action === "pause" || action === "cancel")) {
      ctx.store.update(rec.id, { status: action === "pause" ? "paused" : "cancelled" });
      ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "paused", reason: `${action} requested; open positions settle at their own expiry` });
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && action === "run") {
      if (rec.status !== "active") throw new HttpError(409, { error: `policy is ${rec.status}` });
      const decisions = await runPolicy(ctx.chain, ctx.store, rec);
      return { status: 200, body: { decisions } };
    }
  }
  throw new HttpError(404, { error: "not_found" });
}

export async function serve(ctx: Ctx, req: IncomingMessage, res: ServerResponse) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return void res.writeHead(204).end();
  let status = 200;
  let body: unknown;
  try {
    ({ status, body } = await handle(ctx, req.method ?? "GET", new URL(req.url ?? "/", "http://x"), req));
  } catch (e) {
    if (e instanceof HttpError) ({ status, body } = e);
    else {
      status = 500;
      body = { error: "internal", detail: String((e as Error).message).slice(0, 300) };
    }
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
