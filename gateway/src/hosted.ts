// Hosted makers (DECISIONS E24), the public side: /api/hosted/*.
//
//   POST /api/hosted/intent   { sentence, owner? }          sentence -> rules, with prices next to the reference's (one LLM call)
//   POST /api/hosted/preview  { rules, working_capital_usdc }   the same check for rules edited by hand (no LLM)
//   POST /api/hosted/makers   { owner, rules }              register these rules: their quote key and URL, to sign for
//   POST /api/hosted/prepare  { owner, action, ... }        the market call to sign: deposit, join, leave, withdraw
//   POST /api/hosted/quote    { owner, instrument, side, size }   ask this maker alone, to see it price (an RFQ may not pick it)
//   POST /api/hosted/grant    { owner }                     working capital from the treasury, once per account
//   GET  /api/hosted/makers/:owner                          everything the owner needs to follow its maker
//
// None of these is a permission: rules come into force only when the owner's account signs join_as_maker with their key
// and URL, and only the owner's account can move its vault.
import { Address, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { BOND_USDC, HOSTED_LABEL, type Rules } from "../../shared/src/hosted.ts";
import { openMakerId } from "../../shared/src/openmakers.ts";
import type { Invocation } from "../../shared/src/smartaccount.ts";
import { migrate, type Db } from "../../shared/src/db.ts";
import type { RfqLog, RfqRecord } from "./rfqlog.ts";
import { HttpError } from "./app.ts";

export const isAccount = (a: unknown): a is string => typeof a === "string" && (StrKey.isValidContract(a) || StrKey.isValidEd25519PublicKey(a));

// ------------------------------------------------------------------ working capital

export interface GrantConfig {
  usdc: number;
  /** most grants a day, whatever the treasury holds */
  perDay: number;
  /** a day's grants spend at most this share of what the treasury holds above the reserve */
  share: number;
  /** what the treasury keeps for the faucet: under it, no grant */
  reserveUsdc: number;
}
/** The faucet's 100 USDC is the bond; this is what the maker works with. Accounts are free to create, so only the day's
 *  total protects the treasury (DECISIONS E26): 75 a day is what its automatic refill can bring back. */
export const DEFAULT_GRANT: GrantConfig = { usdc: 200, perDay: 75, share: 0.5, reserveUsdc: 10_000 };

export interface GrantStore {
  get(address: string): Promise<{ at: number; tx: string | null } | null>;
  save(address: string, at: number, tx: string | null): Promise<void>;
  startedSince(since: number): Promise<number>;
}
export class MemoryGrantStore implements GrantStore {
  rows = new Map<string, { at: number; tx: string | null }>();
  async get(a: string) { return this.rows.get(a) ?? null; }
  async save(a: string, at: number, tx: string | null) { this.rows.set(a, { at, tx }); }
  async startedSince(since: number) { return [...this.rows.values()].filter((r) => r.at >= since).length; }
}
export class PgGrantStore implements GrantStore {
  private db: Db;
  private constructor(db: Db) { this.db = db; }
  static async open(db: Db) {
    await migrate(db, "maker_grants", [{ name: "001_maker_grants", sql: "CREATE TABLE IF NOT EXISTS maker_grants (address TEXT PRIMARY KEY, at BIGINT NOT NULL, tx TEXT)" }]);
    return new PgGrantStore(db);
  }
  async get(a: string) {
    const r = (await this.db.query<any>("SELECT at, tx FROM maker_grants WHERE address = ?", [a]))[0];
    return r ? { at: Number(r.at), tx: r.tx } : null;
  }
  async save(a: string, at: number, tx: string | null) {
    await this.db.run("INSERT INTO maker_grants (address, at, tx) VALUES (?, ?, ?) ON CONFLICT (address) DO UPDATE SET at = excluded.at, tx = excluded.tx", [a, at, tx]);
  }
  async startedSince(since: number) {
    return Number((await this.db.query<any>("SELECT count(*) AS n FROM maker_grants WHERE at >= ?", [since]))[0]?.n ?? 0);
  }
}

/** One grant per account, ever; a day's cap that shrinks with the treasury; never the faucet's reserve. One at a time, so the caps can't be raced. */
export class MakerGrant {
  readonly cfg: GrantConfig;
  private store: GrantStore;
  private send: (to: string, usdc: number) => Promise<string>;
  private treasuryUsdc: () => Promise<number>;
  private now: () => number;
  private turn: Promise<unknown> = Promise.resolve();
  constructor(cfg: GrantConfig, store: GrantStore, send: (to: string, usdc: number) => Promise<string>, treasuryUsdc: () => Promise<number>, now: () => number) {
    this.cfg = cfg;
    this.store = store;
    this.send = send;
    this.treasuryUsdc = treasuryUsdc;
    this.now = now;
  }
  claim(address: string) {
    const run = this.turn.catch(() => {}).then(() => this.claimInTurn(address));
    this.turn = run.catch(() => {});
    return run;
  }
  private async claimInTurn(address: string) {
    const now = this.now();
    const day = now - (now % 86_400);
    // a grant is recorded before it is sent. A send that failed or was never confirmed isn't retried: it may have gone through
    if (await this.store.get(address)) throw new HttpError(429, { error: "already_granted", detail: "one grant of working capital per account" });
    const [today, left] = await Promise.all([this.store.startedSince(day), this.treasuryUsdc()]);
    if (left - this.cfg.usdc < this.cfg.reserveUsdc) throw new HttpError(429, { error: "treasury_low", detail: "the treasury keeps what is left for the faucet" });
    // from what the day started with, so the cap doesn't fall with each grant; at least one while there is money above the reserve
    const cap = Math.min(this.cfg.perDay, Math.max(1, Math.floor(((left + today * this.cfg.usdc - this.cfg.reserveUsdc) * this.cfg.share) / this.cfg.usdc)));
    if (today >= cap) throw new HttpError(429, { error: "daily_cap", detail: `${cap} grants today`, retry_at: new Date((day + 86_400) * 1000).toISOString() });
    await this.store.save(address, now, null);
    const tx = await this.send(address, this.cfg.usdc);
    await this.store.save(address, now, tx);
    return { usdc: this.cfg.usdc, tx };
  }
}

// ------------------------------------------------------------------ routes

export interface HostedDeps {
  /** the hosted-maker service (quoter/src/ombrelle_quoter/hosted.py), with the internal token */
  service(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: any }>;
  agent(path: string, body: unknown): Promise<{ status: number; body: any }>;
  /** what the market holds for this account now (USDC in stroops) */
  onChain(owner: string): Promise<{ key: string | null; url: string | null; bond: bigint; vault: bigint; balance: bigint }>;
  /** simulate a call and return the auth entries to sign */
  prepare(inv: Invocation): Promise<{ func: string; auth: string[]; latest_ledger: number }>;
  market: string;
  usdc: string;
  grant?: MakerGrant;
  rfqLog?: RfqLog;
  /** our own accounts: shown, never counted */
  ours: ReadonlySet<string>;
  now(): number;
}

const bad = (detail: string) => new HttpError(400, { error: "bad_request", detail });
const usdc = (stroops: bigint) => `${stroops / 10_000_000n}.${String(stroops % 10_000_000n).padStart(7, "0")}`;
/** "12.5" or 12.5 -> stroops, or null */
export function toStroops(v: unknown): bigint | null {
  const s = typeof v === "number" ? String(v) : v;
  if (typeof s !== "string" || !/^\d{1,9}(\.\d{1,7})?$/.test(s)) return null;
  const [int, frac = ""] = s.split(".");
  const n = BigInt(int) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  return n > 0n ? n : null;
}

export function createHosted(d: HostedDeps) {
  const ok = (r: { status: number; body: any }) => {
    if (r.status === 200) return r.body;
    const detail = r.body?.detail;
    throw new HttpError(r.status >= 500 ? 502 : r.status, r.status === 422 ? { error: "bad_rules", detail: Array.isArray(detail) ? detail.map((x: any) => `${(x.loc ?? []).slice(1).join(".")}: ${x.msg}`).slice(0, 5) : detail } : typeof detail === "object" ? detail : (r.body ?? { error: "upstream_error" }));
  };
  const ownerOf = (b: any): string => {
    if (!isAccount(b?.owner)) throw bad("owner: the G... or C... account that will own the maker");
    return b.owner;
  };
  const preview = async (rules: unknown, capital: unknown) => ok(await d.service("POST", "/preview", { rules, capital_usdc: capital }));

  async function intent(b: any) {
    const owner = b?.owner === undefined ? null : ownerOf(b);
    const [chain, mine] = owner ? await Promise.all([d.onChain(owner), d.service("GET", `/owners/${owner}`).then(ok)]) : [null, null];
    const r = await d.agent("/maker-intent", { sentence: b?.sentence, current: mine?.live?.rules ?? null, balance_usdc: chain ? Number(usdc(chain.balance)) : 0 });
    if (r.status !== 200) return r;
    if (r.body.decision !== "rules") return { status: 200, body: r.body };
    return { status: 200, body: { ...r.body, preview: await preview(r.body.rules, r.body.working_capital_usdc), bond_usdc: BOND_USDC } };
  }

  // every owner's page polls: the day's RFQs are read once for all of them, every 15 s
  let day: { at: number; rows: Promise<RfqRecord[]> } | null = null;
  function lastDay(): Promise<RfqRecord[]> {
    const now = d.now();
    if (!day || now - day.at >= 15) {
      day = { at: now, rows: d.rfqLog?.since(now - 86_400, 5000) ?? Promise.resolve([]) };
      day.rows.catch(() => (day = null));
    }
    return day.rows;
  }

  /** The market call for one step, ready to sign. Amounts are decimal USDC; withdraw takes "all". */
  async function prepare(b: any) {
    const owner = ownerOf(b);
    const who = new Address(owner).toScVal();
    const token = new Address(d.usdc).toScVal();
    const money = async () => {
      if (b.action === "withdraw" && b.amount === "all") {
        const { vault } = await d.onChain(owner);
        if (vault <= 0n) throw new HttpError(409, { error: "vault_empty" });
        return vault;
      }
      const n = toStroops(b.amount);
      if (n === null) throw bad('amount: USDC as a decimal ("300" or "12.5")');
      return n;
    };
    let fn: string, args: xdr.ScVal[];
    if (b.action === "deposit" || b.action === "withdraw") {
      fn = `maker_${b.action}`;
      args = [who, token, nativeToScVal(await money(), { type: "i128" })];
    } else if (b.action === "join") {
      const v = (ok(await d.service("GET", `/owners/${owner}`)).versions as any[]).find((x) => x.version === b.version);
      if (!v) throw new HttpError(404, { error: "unknown_version", detail: "register the rules first (POST /api/hosted/makers)" });
      const { bond, vault } = await d.onChain(owner);
      if (bond === 0n && vault < BigInt(BOND_USDC) * 10_000_000n) throw new HttpError(409, { error: "bond_missing", detail: `deposit at least ${BOND_USDC} USDC first: the bond is taken from the vault` });
      fn = "join_as_maker";
      args = [who, xdr.ScVal.scvBytes(Buffer.from(v.quote_key, "hex")), xdr.ScVal.scvString(v.rfq_url)];
    } else if (b.action === "leave") {
      fn = "leave_as_maker";
      args = [who];
    } else throw bad("action: deposit, join, leave or withdraw");
    return { action: b.action, fn, ...(await d.prepare({ contract: d.market, fn, args })) };
  }

  /** The relay pays only for joins that name a maker we host, with the key and URL of rules registered for that account. */
  async function joinIsHosted(args: xdr.ScVal[]): Promise<boolean> {
    try {
      const [owner, key, url] = args.map((a) => scValToNative(a));
      if (args.length !== 3 || !isAccount(owner)) return false;
      const { versions } = ok(await d.service("GET", `/owners/${owner}`));
      return versions.some((v: any) => v.rfq_url === String(url) && v.quote_key === Buffer.from(key).toString("hex"));
    } catch (e) {
      if (e instanceof HttpError && e.status >= 500) throw e;
      return false;
    }
  }

  async function status(owner: string) {
    if (!isAccount(owner)) throw bad("a G... or C... account");
    const [chain, mine, log] = await Promise.all([d.onChain(owner), d.service("GET", `/owners/${owner}`).then(ok), lastDay()]);
    const id = openMakerId(owner);
    // the chain says which rules are in force; the service follows within seconds
    const inForce = mine.versions.find((v: any) => v.rfq_url === chain.url && v.quote_key === chain.key) ?? null;
    const state = !chain.key ? (mine.versions.length ? "not_joined" : "none") : !inForce ? "elsewhere" : inForce.rules.paused ? "paused" : mine.live?.version === inForce.version ? "live" : "starting";
    return {
      owner, state, label: HOSTED_LABEL, ours: d.ours.has(owner), maker_id: id, in_force: inForce, versions: mine.versions,
      vault_usdc: usdc(chain.vault), in_use_usdc: mine.vault?.in_use_usdc ?? null, bond_usdc: usdc(chain.bond), balance_usdc: usdc(chain.balance),
      max_loss_usdc: mine.vault ? (Number(usdc(chain.vault)) + Number(mine.vault.in_use_usdc)).toFixed(7) : usdc(chain.vault),
      samples: mine.samples ?? [], recent_quotes: mine.recent_quotes,
      last_24h: {
        asked: log.filter((r) => r.quotes.some((q) => q.maker === id) || r.dropped.some((x) => x.maker === id && x.kind !== "cooling_down")).length,
        quoted: log.filter((r) => r.quotes.some((q) => q.maker === id)).length,
        won: log.filter((r) => r.winner === id).length,
        note: "RFQs of the public gateway. Each one asks at most 4 hosted makers, picked at random.",
      },
    };
  }

  return {
    intent, prepare, joinIsHosted, status,
    async preview(b: any) { return preview(b?.rules, b?.working_capital_usdc); },
    async create(b: any) {
      const v = ok(await d.service("POST", "/versions", { owner: ownerOf(b), rules: b.rules as Rules }));
      return { ...v, bond_usdc: BOND_USDC, next: "sign deposit (first time), then join: POST /api/hosted/prepare" };
    },
    async quote(b: any) {
      const live = ok(await d.service("GET", `/owners/${ownerOf(b)}`)).live;
      if (!live) throw new HttpError(409, { error: "not_live", detail: "this maker isn't in force yet" });
      return ok(await d.service("POST", `/h/${live.version}/rfq`, { instrument: b.instrument, side: b.side, size: b.size, taker: b.taker ?? null }));
    },
    async grant(b: any) {
      const owner = ownerOf(b);
      if (!d.grant) throw new HttpError(404, { error: "not_found" });
      if (!ok(await d.service("GET", `/owners/${owner}`)).versions.length) throw new HttpError(409, { error: "no_rules", detail: "register the maker's rules first (POST /api/hosted/makers)" });
      return d.grant.claim(owner);
    },
  };
}
export type HostedApi = ReturnType<typeof createHosted>;
