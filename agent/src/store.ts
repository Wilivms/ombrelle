// Policies and the decision log. Backends: JSON files under agent/data/
// (local dev) or Postgres (DATABASE_URL, Aiven). The Store keeps everything
// in memory (one agent runs at a time, enforced by a Postgres lease) and
// writes through to the backend in order; `flush()` waits for the writes.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { migrate, type Db } from "../../shared/src/db.ts";
import type { DraftPolicy, Policy } from "./policy.ts";
import type { Rules } from "./chainio.ts";

export type Status = "draft" | "active" | "paused" | "ended" | "cancelled";

export interface PolicyRecord {
  id: string;
  account: string;
  rules: Rules;
  status: Status;
  sentence: string;
  message: string; // what the model told the user
  model: string;
  draft: DraftPolicy;
  policy: Policy;
  created_at: string;
  activated_at: string | null;
  last_run_at: string | null;
}

export interface Decision {
  ts: number;
  policy: string;
  kind: "fill" | "skip" | "no_quote" | "rejected" | "error" | "activated" | "paused" | "cancelled" | "ended" | "refused_price" | "floor" | "migrated";
  reason: string;
  leg?: { side: "buy" | "sell"; type: string; size: number };
  chosen?: { series: number; expiry: number; strike: number; premium: number; nonce: string; maker?: string; maker_address?: string; why_maker?: string };
  /** per candidate series: the winning maker's premium, every maker's quote, and why makers were dropped */
  alternatives?: {
    series: number; expiry: number; strike: number; premium: number | null; maker?: string; error?: string;
    quotes?: { maker: string; premium: number }[]; dropped?: { maker: string; kind: string; reason: string }[];
  }[];
  tx?: string;
  via?: string;
  status?: string;
}

/** What a policy did or became. Never forgotten: the executor counts its own trades and its spending from these. */
const isEvent = (d: Decision) => !["skip", "no_quote", "rejected", "refused_price", "error"].includes(d.kind);
/** Routine lines ("still open", "no quote"), one or more per policy every 5 minutes: only the last ones stay in memory. */
export const ROUTINE_KEPT = 500;
const DRAFT_KEPT_MS = 24 * 3600 * 1000;

/** `log` without the routine lines older than each policy's last ROUTINE_KEPT. */
function recent(log: Decision[]): Decision[] {
  const seen = new Map<string, number>();
  const kept: Decision[] = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const d = log[i];
    if (!isEvent(d)) {
      const n = (seen.get(d.policy) ?? 0) + 1;
      seen.set(d.policy, n);
      if (n > ROUTINE_KEPT) continue;
    }
    kept.push(d);
  }
  return kept.reverse();
}

export interface Backend {
  readonly kind: "file" | "postgres";
  load(): Promise<{ policies: PolicyRecord[]; decisions: Decision[] }>;
  savePolicy(p: PolicyRecord, all: PolicyRecord[]): Promise<void>;
  appendDecision(d: Decision): Promise<void>;
}

export class FileBackend implements Backend {
  readonly kind = "file" as const;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  async load() {
    const pf = join(this.dir, "policies.json");
    const df = join(this.dir, "decisions.jsonl");
    return {
      policies: existsSync(pf) ? (JSON.parse(readFileSync(pf, "utf8")) as PolicyRecord[]) : [],
      decisions: existsSync(df) ? readFileSync(df, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Decision) : [],
    };
  }
  async savePolicy(_p: PolicyRecord, all: PolicyRecord[]) {
    writeFileSync(join(this.dir, "policies.json"), JSON.stringify(all, null, 2));
  }
  async appendDecision(d: Decision) {
    appendFileSync(join(this.dir, "decisions.jsonl"), JSON.stringify(d) + "\n");
  }
}

export const AGENT_MIGRATIONS = [
  {
    name: "001_agent",
    sql: `CREATE TABLE IF NOT EXISTS agent_policies (id TEXT PRIMARY KEY, account TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, doc JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS agent_decisions (seq BIGSERIAL PRIMARY KEY, policy TEXT NOT NULL, ts BIGINT NOT NULL, kind TEXT NOT NULL, doc JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS agent_decisions_policy ON agent_decisions (policy, seq);`,
  },
];

export class PgBackend implements Backend {
  readonly kind = "postgres" as const;
  readonly db: Db;
  private constructor(db: Db) {
    this.db = db;
  }
  static async open(db: Db) {
    await migrate(db, "agent", AGENT_MIGRATIONS);
    return new PgBackend(db);
  }
  async load() {
    const policies = (await this.db.query<{ doc: PolicyRecord }>("SELECT doc FROM agent_policies ORDER BY created_at")).map((r) => r.doc);
    // the table keeps every line; the agent's memory does not need the old routine ones
    const decisions = (
      await this.db.query<{ doc: Decision }>(
        `SELECT doc FROM (
           SELECT seq, doc, routine, row_number() OVER (PARTITION BY policy, routine ORDER BY seq DESC) AS n
           FROM (SELECT seq, doc, policy, kind IN ('skip', 'no_quote', 'rejected', 'refused_price', 'error') AS routine FROM agent_decisions) a
         ) b WHERE NOT routine OR n <= ${ROUTINE_KEPT} ORDER BY seq`,
      )
    ).map((r) => r.doc);
    return { policies, decisions };
  }
  async savePolicy(p: PolicyRecord) {
    await this.db.run(
      `INSERT INTO agent_policies (id, account, status, created_at, doc) VALUES (?, ?, ?, ?, ?::jsonb)
       ON CONFLICT (id) DO UPDATE SET account = excluded.account, status = excluded.status, doc = excluded.doc`,
      [p.id, p.account, p.status, p.created_at, JSON.stringify(p)],
    );
  }
  async appendDecision(d: Decision) {
    // a retry after a lost connection may repeat an insert that did commit: the same decision is stored once
    const doc = JSON.stringify(d);
    await this.db.run(
      `INSERT INTO agent_decisions (policy, ts, kind, doc) SELECT ?, ?::bigint, ?, ?::jsonb
       WHERE NOT EXISTS (SELECT 1 FROM agent_decisions WHERE policy = ? AND ts = ?::bigint AND doc = ?::jsonb)`,
      [d.policy, d.ts, d.kind, doc, d.policy, d.ts, doc],
    );
  }
}

/** Worth trying again: no SQLSTATE (the connection failed), or a class that says "not now": connection (08),
 *  rollback (40), resources (53), operator intervention (57), system (58). */
export const isTransient = (e: unknown): boolean => {
  const code = (e as { code?: unknown })?.code;
  return typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code) || /^(08|40|53|57|58)/.test(code);
};

export class Store {
  readonly backend: Backend;
  private policies = new Map<string, PolicyRecord>();
  private log_: Decision[] = [];
  private pending: Promise<void> = Promise.resolve();
  private lost = 0;
  private waiting = 0;
  private retryMs: number;
  private sinceTrim = 0;

  private constructor(backend: Backend, retryMs: number) {
    this.backend = backend;
    this.retryMs = retryMs;
  }

  /** Load everything from the backend (a directory path means the file backend). */
  static async open(backend: Backend | string, opts: { retryMs?: number } = {}): Promise<Store> {
    const b = typeof backend === "string" ? new FileBackend(backend) : backend;
    const s = new Store(b, opts.retryMs ?? 1000);
    const { policies, decisions } = await b.load();
    for (const p of policies) s.policies.set(p.id, p);
    s.forgetDrafts();
    s.log_ = recent(decisions);
    return s;
  }

  /**
   * Writes are queued in order. A write the database could not take (connection lost, restart, no free slot) is
   * tried again, every minute at most, until it goes through: losing a fill here would make the agent buy the same
   * protection again after a restart. A write whose data the database refuses can never succeed: it is logged,
   * counted and skipped, so it does not hold back the ones behind it. Health reports both counts.
   */
  private write(fn: () => Promise<void>) {
    this.waiting++;
    this.pending = this.pending.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await fn();
          break;
        } catch (e) {
          const retry = isTransient(e);
          console.error(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: retry ? "store_write_retry" : "store_write_failed", attempt: attempt + 1, error: String((e as Error)?.message ?? e).slice(0, 300) }));
          if (!retry) {
            this.lost++;
            break;
          }
          await new Promise((r) => setTimeout(r, Math.min(60_000, this.retryMs * 2 ** Math.min(attempt, 10))));
        }
      }
      this.waiting--;
    });
  }
  flush(): Promise<void> {
    return this.pending;
  }
  /** writes the backend refused for good */
  get errors() {
    return this.lost;
  }
  /** writes not saved yet */
  get unsaved() {
    return this.waiting;
  }

  private save(p: PolicyRecord) {
    const snapshot = structuredClone(p);
    const all = [...this.policies.values()].map((x) => structuredClone(x));
    this.write(() => this.backend.savePolicy(snapshot, all));
  }

  /** An unsigned draft is someone's sentence, useful for the minutes it takes to sign it: gone from here after a day. */
  private forgetDrafts() {
    const old = new Date(Date.now() - DRAFT_KEPT_MS).toISOString();
    for (const p of this.policies.values()) if (p.status === "draft" && p.created_at < old) this.policies.delete(p.id);
  }

  create(p: Omit<PolicyRecord, "id" | "status" | "created_at" | "activated_at" | "last_run_at">): PolicyRecord {
    const rec: PolicyRecord = { ...p, id: randomUUID(), status: "draft", created_at: new Date().toISOString(), activated_at: null, last_run_at: null };
    this.policies.set(rec.id, rec);
    this.forgetDrafts();
    this.save(rec);
    return rec;
  }

  get(id: string) {
    return this.policies.get(id);
  }

  list(account?: string) {
    return [...this.policies.values()].filter((p) => !account || p.account === account).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  update(id: string, patch: Partial<PolicyRecord>) {
    const p = this.policies.get(id);
    if (!p) throw new Error(`no policy ${id}`);
    Object.assign(p, patch);
    this.save(p);
    return p;
  }

  log(d: Decision) {
    this.log_.push(d);
    if (++this.sinceTrim >= ROUTINE_KEPT) {
      this.log_ = recent(this.log_);
      this.sinceTrim = 0;
    }
    this.write(() => this.backend.appendDecision(d));
    console.log(JSON.stringify({ time: new Date(d.ts * 1000).toISOString(), svc: "agent", ...d }));
  }

  /** Every trade a policy made, newest first. Not a window on the log: a trade forgotten is a trade made twice. */
  fills(policy: string): Decision[] {
    return this.log_.filter((d) => d.policy === policy && d.kind === "fill").reverse();
  }

  /** The last lines of the log, for people to read. Never count trades with it: use `fills`. */
  decisions(policy?: string, limit = 200): Decision[] {
    return this.log_.filter((d) => !policy || d.policy === policy).slice(-limit).reverse();
  }
}
