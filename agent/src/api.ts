// Agent HTTP API (shapes documented in docs/api.md).
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Chain, Rules } from "./chainio.ts";
import { LIST_UNTIL, refloor, runPolicy, setTotal } from "./executor.ts";
import { chooseFloor, FLOOR_DATE_MIN_TENOR, floorHorizon, freeAt, periodBudget, premiumUsedAt } from "./planner.ts";
import { restate } from "./restate.ts";
import { strikeOnTick, VISITORS, type Listing, type OnDemand } from "./ondemand.ts";
import { lastExpiryTime } from "../../shared/src/grid.ts";
import type { IntentModel } from "./llm.ts";
import { GuardError, type LoanGuards } from "./loans.ts";
import { makerIntent, type MakerIntentModel } from "./makerintent.ts";
import { RulesSchema } from "../../shared/src/hosted.ts";
import { budgetEnforcement, coverageProblems, isFixed, PolicyRejected, requiredLimits, validateDraft } from "./policy.ts";
import { applyDefaultBudget, describe, indicativePricing, liveDefaultBudget, type Indicative } from "./pricing.ts";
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
  /** sentence -> hosted maker rules (makerintent.ts) */
  makerModel?: MakerIntentModel;
  defaults: { account: string; rules: Rules };
  /** the agent's public key: the signer an owner puts in its rules */
  agentSigner?: string;
  onActivated?: () => void;
  startedAt: string;
  lastCycle: () => string | null;
  /** lists the put of a date the grid doesn't have (DECISIONS E21); absent: only what is listed is used */
  onDemand?: OnDemand;
  /** loans watched for their owners (loans.ts, docs/loan-guard.md) */
  guards?: LoanGuards;
  /** cancel waits this long for the owner's rule removal to show on RPC (default 8 × 2.5 s) */
  cancelWait?: { tries: number; ms: number };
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
  // fixed floor (null for rolling policies and covered calls); max_premium_per_week then equals the total
  mode: p.policy.strategy === "covered_call_weekly" ? "covered_call" : isFixed(p.policy) ? "fixed" : "rolling",
  budget_kind: isFixed(p.policy) ? "total" : "weekly",
  max_premium_total: p.policy.maxPremiumTotal != null ? p.policy.maxPremiumTotal.toFixed(7) : null,
  floor_usd: p.policy.floorStrike != null ? p.policy.floorStrike.toFixed(7) : null,
  floor_value_usd: p.policy.floorStrike != null ? (p.policy.floorStrike * p.policy.size).toFixed(2) : null,
  floor_until: p.policy.floorExpiry ?? null,
  floor_until_iso: p.policy.floorExpiry != null ? new Date(p.policy.floorExpiry * 1000).toISOString() : null,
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

function checkSentence(s: unknown): asserts s is string {
  if (typeof s !== "string" || !s.trim() || s.length > 500) throw new HttpError(400, { error: "sentence (1-500 chars) required" });
  // Postgres can't store these, and no sentence needs them
  if (s.includes("\u0000") || !s.isWellFormed()) throw new HttpError(400, { error: "bad_characters", detail: "the sentence contains characters that are not text" });
}

export async function handle(ctx: Ctx, method: string, url: URL, req: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);

  if (method === "GET" && path === "/health") {
    const active = ctx.store.list().filter((p) => p.status === "active").length;
    // a write in flight is normal; it is a problem once one is lost, or when they pile up because the database is away
    const ok = ctx.store.errors === 0 && ctx.store.unsaved < 50;
    return {
      status: ok ? 200 : 503,
      body: { ok, started_at: ctx.startedAt, last_cycle: ctx.lastCycle(), active_policies: active, default_account: ctx.defaults.account, store: ctx.store.backend.kind, store_write_errors: ctx.store.errors, store_unsaved: ctx.store.unsaved, loan_guards: ctx.guards ? { active: ctx.guards.active().length, last_pass: ctx.guards.lastPass } : null, on_demand: ctx.onDemand ? { ...ctx.onDemand.usage(), limits: ctx.onDemand.limits } : null },
    };
  }
  // writes (and the LLM call behind /intent) only from the gateway when INTERNAL_TOKEN is set:
  // the gateway applies rate limits, request size limits and CORS for the public
  if (method !== "GET" && !internalOk(req)) throw new HttpError(403, { error: "forbidden", detail: "write endpoints are served through the gateway (/api/agent/...)" });

  if (path === "/guards" && ctx.guards) {
    if (method === "GET") return { status: 200, body: { guards: ctx.guards.list(url.searchParams.get("account") ?? undefined).slice(0, 50) } };
    if (method === "POST") {
      // two public facts: the rule itself, signed by its owner, is on the chain and says everything else
      const b = await readBody(req);
      if (typeof b.account !== "string" || !Number.isInteger(b.rule) || b.rule < 1 || b.rule > 4_294_967_295) throw new HttpError(400, { error: "bad_request", detail: "{ account: C..., rule: the context rule id the owner signed }" });
      try {
        return { status: 200, body: await ctx.guards.add(b.account, b.rule) };
      } catch (e) {
        if (e instanceof GuardError) throw new HttpError(409, { error: "not_a_guard", detail: e.message });
        throw e;
      }
    }
  }

  if (method === "POST" && path === "/maker-intent") {
    if (!ctx.makerModel) throw new HttpError(404, { error: "not_found" });
    const b = await readBody(req);
    checkSentence(b.sentence);
    const current = b.current == null ? null : RulesSchema.safeParse(b.current);
    if (current && !current.success) throw new HttpError(400, { error: "bad_rules" });
    const balance = Number(b.balance_usdc ?? 0);
    return { status: 200, body: await makerIntent(ctx.makerModel, b.sentence, { balance_usdc: Number.isFinite(balance) ? balance : 0, current: current?.data ?? null }) };
  }

  if (method === "POST" && path === "/intent") {
    const t0 = performance.now();
    const ms: Record<string, number> = {};
    const lap = (name: string) => void (ms[name] = Math.round(performance.now() - t0));
    const b = await readBody(req);
    checkSentence(b.sentence);
    const account: string = b.account ?? ctx.defaults.account;
    // only the demo account has standing rules; any other owner signs one per policy (activate { rules })
    const rules: Rules | undefined = (account === ctx.defaults.account ? ctx.defaults.rules : undefined);
    // no rules yet (a new account): the draft says what to install, activate { rules } then attaches them
    const now = ctx.chain.now();
    const [holdings, xlm, btc] = await Promise.all([ctx.chain.balances(account), ctx.chain.spot("XLM"), ctx.chain.spot("BTC")]);
    const today = new Date(now * 1000).toISOString().slice(0, 10);
    // the listed options are read while the model answers
    const listedP = Promise.all([ctx.chain.series("XLM"), ctx.chain.series("BTC")]).then(([XLM, BTC]) => ({ XLM, BTC }), () => null);
    lap("account");
    const { intent, model } = await ctx.model.parse(b.sentence, { today, holdings, spot: { XLM: xlm, BTC: btc } });
    lap("model");
    if (intent.decision !== "policy" || !intent.policy) return { status: 200, body: { decision: intent.decision, message: intent.message, model } };
    let policy;
    try {
      policy = validateDraft(intent.policy, holdings, intent.policy.asset === "XLM" ? xlm : btc, now, b.sentence);
    } catch (e) {
      if (e instanceof PolicyRejected) return { status: 200, body: { decision: "invalid", message: intent.message, problems: e.problems, draft: intent.policy, model } };
      throw e;
    }
    const installedP = rules ? ctx.chain.installed(account, rules.market) : Promise.resolve(null);
    installedP.catch(() => {}); // awaited below; a failure while the option is being listed must not go unhandled
    const spot = intent.policy.asset === "XLM" ? xlm : btc;
    const all = await listedP;
    let series = all?.[policy.asset] ?? null;
    let listing: Listing | null = null;
    if (isFixed(policy)) {
      // a fixed floor is chosen now and kept: the put expiring on the end date at 08:00 UTC, at the highest strike on
      // the on-chain tick at or below the level, listed now if it isn't yet (DECISIONS E21). An end after the last
      // listable day gets that day's put, and the days after it are said (`uncovered`)
      const date = lastExpiryTime(Math.min(policy.end, LIST_UNTIL));
      if (ctx.onDemand && all && series && date >= now + FLOOR_DATE_MIN_TENOR) {
        const tick = await ctx.chain.strikeTick(policy.asset).catch(() => null);
        const strike = tick === null ? 0 : strikeOnTick(spot, policy.putStrikePct!, tick);
        if (strike > 0) {
          // counted per account: the platform's proxy hides the visitor's IP (DECISIONS E21)
          listing = await ctx.onDemand.put(policy.asset, strike, date, account === ctx.defaults.account ? VISITORS : account, series, all.XLM.length + all.BTC.length);
          if (listing.series !== null) {
            const s = { id: listing.series, asset: policy.asset, kind: "put" as const, strike, expiry: date };
            if (!series.some((x) => x.id === s.id)) series = [...series, s];
            Object.assign(policy, { floorStrike: strike, floorExpiry: date, floorDate: date });
          }
        }
      }
      // the put could not be listed: the last listed expiry before the end
      if (policy.floorDate == null && series) {
        const f = chooseFloor(series, spot, policy.putStrikePct!, now, floorHorizon(policy.end, policy.end, LIST_UNTIL));
        if (f) Object.assign(policy, { floorStrike: f.strike, floorExpiry: f.expiry });
      }
      lap("listing");
    }
    const installed = await installedP;
    // price it now: the owner sees the cost and whether the budget covers it before signing anything
    let pricing: Indicative = await indicativePricing(ctx.chain, policy, intent.policy, holdings, spot, now, LIST_UNTIL, series ?? undefined, listing?.tx ? listing.series : null).catch((e) => ({
      quoted_at: new Date(now * 1000).toISOString(), legs: [], weekly_cost_usdc: null, weekly_income_usdc: null, first_purchase_usdc: null,
      budget_per_week_usdc: policy.maxPremiumPerWeek.toFixed(7), budget_source: intent.policy!.max_premium_per_week_usdc == null && intent.policy!.max_total_premium_usdc == null ? ("default" as const) : ("stated" as const),
      covers: null, total_cost_usdc: null, budget_total_usdc: policy.maxPremiumTotal != null ? policy.maxPremiumTotal.toFixed(7) : null, floor: null,
      error: String((e as Error)?.message ?? e).slice(0, 160),
    }));
    // no budget stated: a fixed floor's default total comes from today's quote (the 1 %-a-week rule only when nobody quotes)
    if (isFixed(policy) && pricing.budget_source === "default") {
      const d = liveDefaultBudget(pricing, now, holdings.USDC);
      if (d) pricing = applyDefaultBudget(pricing, policy, d.total, d.basis);
      else pricing.default_budget = { rule: "one_percent_week", quote_usdc: null, tail_estimate_usdc: null, margin_pct: null, wanted_usdc: null, balance_usdc: (Math.floor(holdings.USDC * 100) / 100).toFixed(7), capped_by_balance: false };
    }
    lap("quotes");
    const message = describe(intent.message, pricing, policy.asset, listing);
    console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "intent", ms, listing: listing && { status: listing.status, expiry: listing.expiry_iso, strike: listing.strike_usd, series: listing.series, tx: listing.tx, reason: listing.reason } }));
    const rec = ctx.store.create({ account, rules: rules ?? NO_RULES, sentence: b.sentence, message, model, draft: intent.policy, policy });
    return {
      status: 200,
      body: {
        decision: "policy", message, model, policy: view(rec), draft: intent.policy, pricing,
        // fixed floor: the floor in USD, the date it holds until and the total cost (null for covered calls)
        protection: pricing.floor ?? null,
        // the put of the end date (or of the last listable day before it): already listed, listed for this request, or
        // why neither (null: covered calls)
        listing,
        required_limits: requiredLimits(policy, now), installed_limits: installed,
        budget_enforcement: installed ? budgetEnforcement(policy, installed, now) : null, coverage_problems: installed ? coverageProblems(policy, installed) : ["the agent rules are not installed on this account yet"],
        agent_signer: ctx.agentSigner, rule_name: ruleNameFor(rec.id),
      },
    };
  }

  if (method === "GET" && path === "/policies") {
    // a draft is a visitor's sentence that nobody signed: not for everyone to read
    return { status: 200, body: { policies: ctx.store.list(url.searchParams.get("account") ?? undefined).filter((p) => p.status !== "draft").map(view) } };
  }

  if (parts[0] === "policies" && parts[1]) {
    const rec = ctx.store.get(parts[1]);
    if (!rec) throw new HttpError(404, { error: "not_found" });
    const action = parts[2];
    if (method === "GET" && !action) return { status: 200, body: { ...view(rec), decisions: ctx.store.decisions(rec.id, 20) } };
    if (method === "GET" && action === "decisions") return { status: 200, body: { decisions: ctx.store.decisions(rec.id, Number(url.searchParams.get("limit") ?? 200)) } };
    if (method === "POST" && action === "activate") {
      // public (through the gateway): a draft only. A paused policy was paused by the operator and resumes with /resume.
      if (rec.status !== "draft") throw new HttpError(409, { error: `policy is ${rec.status}` });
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
    if (method === "POST" && action === "cancel") {
      // Policy ids are public, so a cancel carries no proof of who sent it. The proof is on-chain: the owner first
      // removes the policy's market rule from the account (a passkey signature), then calls cancel. Without that
      // rule the agent can't trade for the account anyway, so a cancel only records what the owner already did.
      if (rec.status === "cancelled") return { status: 200, body: view(rec) };
      if (rec.status === "ended") throw new HttpError(409, { error: "policy is ended" });
      if (rec.rules.market < 0) throw new HttpError(409, { error: "nothing_to_cancel", detail: "a draft has no rule on the account and never trades" });
      const { tries, ms } = ctx.cancelWait ?? { tries: 8, ms: 2500 };
      let state: "present" | "absent" | "unknown" = "unknown";
      for (let i = 0; i < tries; i++) {
        try {
          state = await ctx.chain.ruleState(rec.account, rec.rules.market);
        } catch {
          state = "unknown";
        }
        if (state === "absent") break;
        if (i < tries - 1) await new Promise((r) => setTimeout(r, ms)); // RPC lag after the owner's remove_context_rule
      }
      if (state === "unknown") throw new HttpError(503, { error: "chain_unreadable", detail: "could not read the account's rules; try again" });
      if (state === "present")
        throw new HttpError(409, { error: "rule_still_installed", detail: `remove context rule ${rec.rules.market} from ${rec.account} first (the owner's signature), then cancel` });
      ctx.store.update(rec.id, { status: "cancelled" });
      ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "cancelled", reason: `market rule ${rec.rules.market} removed from the account by its owner; open positions settle at their own expiry` });
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    // operator only: the gateway does not relay these (anyone could otherwise switch off someone else's policy)
    if (method === "POST" && action === "pause") {
      if (rec.status !== "active") throw new HttpError(409, { error: `policy is ${rec.status}` });
      ctx.store.update(rec.id, { status: "paused" });
      ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "paused", reason: "paused by the operator; open positions settle at their own expiry" });
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && action === "resume") {
      if (rec.status !== "paused") throw new HttpError(409, { error: `policy is ${rec.status}` });
      const installed = await ctx.chain.installed(rec.account, rec.rules.market);
      const problems = coverageProblems(rec.policy, installed);
      if (problems.length) throw new HttpError(409, { error: "onchain_limits_missing", problems, required_limits: requiredLimits(rec.policy) });
      ctx.store.update(rec.id, { status: "active" });
      ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "activated", reason: "resumed by the operator" });
      ctx.onActivated?.();
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && action === "refloor") {
      // operator only (not relayed by the gateway, like pause/resume)
      if (rec.status !== "active" || !isFixed(rec.policy)) throw new HttpError(409, { error: "not an active fixed-floor policy" });
      const body = await readBody(req);
      const why = typeof body.reason === "string" ? body.reason.slice(0, 200) : "operator";
      refloor(ctx.store, rec.id, ctx.chain.now(), why);
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && action === "budget") {
      // operator only (not relayed by the gateway, like refloor): a fixed floor's off-chain total
      if (rec.status !== "active" || !isFixed(rec.policy)) throw new HttpError(409, { error: "not an active fixed-floor policy" });
      const body = await readBody(req);
      const total = Number(body.total_usdc);
      const why = typeof body.reason === "string" ? body.reason.slice(0, 200) : "operator";
      try {
        setTotal(ctx.store, rec.id, total, ctx.chain.now(), why);
      } catch (e) {
        throw new HttpError(400, { error: "bad_total", detail: String((e as Error).message) });
      }
      return { status: 200, body: view(ctx.store.get(rec.id)!) };
    }
    if (method === "POST" && action === "message") {
      // operator only (not relayed by the gateway, like refloor): rebuild the message from the policy's current data
      // (floor, put held, budget paid and left, days with no floor); the owner's sentence is kept as it is
      if (!["active", "paused"].includes(rec.status)) throw new HttpError(409, { error: `policy is ${rec.status}` });
      const body = await readBody(req);
      const why = typeof body.reason === "string" ? body.reason.slice(0, 200) : "operator";
      const p = rec.policy;
      let tail;
      if (isFixed(p) && p.floorExpiry != null) {
        const inst = await ctx.chain.installed(rec.account, rec.rules.market);
        const b = periodBudget(inst, p.asset, p.floorExpiry);
        const perFill = inst.assets.find((a) => a.asset === p.asset)?.maxSizePerFill ?? 0;
        const at = freeAt(b, p.size, p.floorExpiry);
        tail = { sizeFits: p.size <= perFill + 1e-9 && at !== null && at < p.end - 3600, premiumLeft: b.premiumCap - premiumUsedAt(b, p.floorExpiry) };
      }
      const message = restate(rec, ctx.store.fills(rec.id), LIST_UNTIL, tail);
      const was = rec.message;
      if (message !== was) {
        ctx.store.update(rec.id, { message });
        ctx.store.log({ ts: Math.floor(ctx.chain.now()), policy: rec.id, kind: "migrated", reason: `message rebuilt from the policy's current data (${why}); it was: ${was.slice(0, 300)}` });
      }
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
