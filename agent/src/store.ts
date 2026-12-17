// Policies (JSON file) and the decision log (JSON lines), under agent/data/.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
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
  kind: "fill" | "skip" | "no_quote" | "rejected" | "error" | "activated" | "paused" | "ended";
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

export class Store {
  readonly dir: string;
  private policies: Map<string, PolicyRecord>;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "policies.json");
    this.policies = new Map(existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as PolicyRecord[]).map((p) => [p.id, p]) : []);
  }

  private save() {
    writeFileSync(join(this.dir, "policies.json"), JSON.stringify([...this.policies.values()], null, 2));
  }

  create(p: Omit<PolicyRecord, "id" | "status" | "created_at" | "activated_at" | "last_run_at">): PolicyRecord {
    const rec: PolicyRecord = { ...p, id: randomUUID(), status: "draft", created_at: new Date().toISOString(), activated_at: null, last_run_at: null };
    this.policies.set(rec.id, rec);
    this.save();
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
    this.save();
    return p;
  }

  log(d: Decision) {
    appendFileSync(join(this.dir, "decisions.jsonl"), JSON.stringify(d) + "\n");
    console.log(JSON.stringify({ time: new Date(d.ts * 1000).toISOString(), svc: "agent", ...d }));
  }

  decisions(policy?: string, limit = 200): Decision[] {
    const f = join(this.dir, "decisions.jsonl");
    if (!existsSync(f)) return [];
    const all = readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Decision);
    return all.filter((d) => !policy || d.policy === policy).slice(-limit).reverse();
  }
}
