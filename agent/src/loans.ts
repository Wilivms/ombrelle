// The loan guard (docs/loan-guard.md): watches loans whose owner signed the `loan_guard` rule, sells the put that
// covers one when it nears liquidation, and repays with what the put earned. What it may do is enforced on-chain by
// contracts/ombrelle_policy/loan_guard; this file only decides when.
//
// A guard is two facts, an account and a rule id. Everything else is read from the chain, so anybody may register one:
// a false one is refused, and a true one does only what its owner signed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Kv } from "../../shared/src/db.ts";
import { GUARD, guardStep, health, leastPremium, liquidationPrice, sizeToSell, type GuardStep, type GuardView } from "../../shared/src/loanguard.ts";
import type { PoolLoan } from "../../shared/src/blendpool.ts";
import type { Aggregate, RfqResponse } from "../../shared/src/rfq.ts";

/** What the owner signed, as the contract returns it, in plain units. */
export interface GuardRule {
  series: number;
  strike: number;
  expiry: number;
  maxSize: number;
  trigger: number;
  sold: number;
  earned: number;
  repaid: number;
  /** earned by the put, payout at expiry included, and not repaid yet */
  available: number;
}

export interface LoanChain {
  now(): number;
  /** the guard's rule on this account, "absent" when its owner took it off; throws when the chain can't be read */
  guardRule(account: string, rule: number): Promise<GuardRule | "absent">;
  /** why this rule isn't a guard this agent can run, or null */
  guardProblem(account: string, rule: number): Promise<string | null>;
  loan(account: string): Promise<(PoolLoan & { liquidating: boolean }) | null>;
  /** units of the put on the account, and its USDC */
  holdings(account: string, series: number): Promise<{ held: number; usdc: number }>;
  /** the price the loan's pool uses */
  poolPrice(): Promise<number>;
  settled(expiry: number): Promise<number | null>;
  quote(req: { instrument: { type: "Put"; legs: number[] }; side: "sell_long"; size: string; taker: string }): Promise<Aggregate>;
  sellCover(account: string, rule: number, q: RfqResponse): Promise<{ hash: string; via: string }>;
  repayLoan(account: string, rule: number, usdc: number, closeLiquidation: boolean): Promise<{ hash: string; via: string }>;
}

export interface GuardEvent {
  at: number;
  kind: "started" | "sold" | "repaid" | "refused" | "error" | "ended" | "cancelled";
  text: string;
  tx?: string;
  usdc?: number;
  size?: number;
  health?: number;
  price?: number;
}
export interface GuardRecord {
  id: string; // `${account}:${rule}`
  account: string;
  rule: number;
  status: "active" | "ended" | "cancelled";
  series: number;
  strike: number;
  expiry: number;
  created_at: number;
  checked_at: number | null;
  /** last full read: what the site shows */
  health: number | null;
  price: number | null;
  owed: number | null;
  liquidation_price: number | null;
  /** units of the put on the account, last seen before the expiry */
  held: number;
  sold: number;
  earned: number;
  repaid: number;
  saying: string;
  events: GuardEvent[];
}

export interface GuardBook {
  load(): Promise<GuardRecord[]>;
  save(all: GuardRecord[]): Promise<void>;
}
const KEY = "loan_guards";
export const kvGuards = (kv: Kv): GuardBook => ({ load: async () => (await kv.get<GuardRecord[]>(KEY)) ?? [], save: (x) => kv.set(KEY, x) });
export const fileGuards = (path: string): GuardBook => ({
  load: async () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []),
  save: async (x) => writeFileSync(path, JSON.stringify(x, null, 2)),
});

export const GUARD_LIMITS = {
  /** guards watched at once */
  active: 200,
  /** a loan far from its trigger is read in full only this often, seconds; in between, one price for all is enough */
  fullReadEvery: 600,
  /** "near": within this of the price that triggers a sale */
  near: 1.05,
  events: 40,
  /** ended guards kept for the site */
  ended: 200,
};
const r7 = (x: number) => Math.floor(x * 1e7 + 1e-3) / 1e7;
const fixed = (x: number) => x.toFixed(7).replace(/\.?0+$/, "");

export class GuardError extends Error {}

export class LoanGuards {
  readonly chain: LoanChain;
  private book: GuardBook;
  private all: Map<string, GuardRecord>;
  /** loans as last read, to decide from the price alone whether a full read is due */
  private due = new Map<string, number>();
  private asked = new Map<string, number>();
  private checking = new Map<string, Promise<void>>();
  private saving: Promise<void> = Promise.resolve();
  lastPass: number | null = null;

  private constructor(chain: LoanChain, book: GuardBook, records: GuardRecord[]) {
    this.chain = chain;
    this.book = book;
    this.all = new Map(records.map((r) => [r.id, r]));
  }
  static async open(chain: LoanChain, book: GuardBook) {
    return new LoanGuards(chain, book, await book.load());
  }

  list = (account?: string) => [...this.all.values()].filter((g) => !account || g.account === account).sort((a, b) => b.created_at - a.created_at);
  active = () => this.list().filter((g) => g.status === "active");

  /** The state lives on-chain: a lost write only costs the log lines it held, so it is logged and the next one carries on. */
  private save() {
    const ended = this.list().filter((g) => g.status !== "active").slice(GUARD_LIMITS.ended);
    for (const g of ended) this.all.delete(g.id);
    const snapshot = structuredClone([...this.all.values()]);
    this.saving = this.saving.then(() => this.book.save(snapshot)).catch((e) => console.error(JSON.stringify({ svc: "agent", kind: "guard_save_failed", error: String(e?.message ?? e).slice(0, 200) })));
    return this.saving;
  }
  private note(g: GuardRecord, e: Omit<GuardEvent, "at">) {
    const last = g.events.at(-1);
    // the same refusal every minute is one line, not sixty
    if (last && last.kind === e.kind && last.text === e.text && !e.tx) return;
    g.events = [...g.events, { at: Math.floor(this.chain.now()), ...e }].slice(-GUARD_LIMITS.events);
    console.log(JSON.stringify({ time: new Date().toISOString(), svc: "agent", guard: g.id, ...e, kind: `guard_${e.kind}` }));
  }

  /** Start watching a loan, once its owner signed the rule. Asked again for a known one, it looks at it now: that is how the site tells it was stopped. */
  async add(account: string, rule: number): Promise<GuardRecord> {
    const id = `${account}:${rule}`;
    const known = this.all.get(id);
    if (known) {
      if (known.status === "active" && this.chain.now() - (this.asked.get(id) ?? 0) > 10) {
        this.asked.set(id, this.chain.now());
        await this.check(known);
      }
      return known;
    }
    const problem = await this.chain.guardProblem(account, rule);
    if (problem) throw new GuardError(problem);
    if (this.active().length >= GUARD_LIMITS.active) throw new GuardError("the agent already watches as many loans as it can");
    const signed = await this.chain.guardRule(account, rule);
    if (signed === "absent") throw new GuardError("this rule is not on the account");
    const now = Math.floor(this.chain.now());
    const g: GuardRecord = {
      id, account, rule, status: "active", series: signed.series, strike: signed.strike, expiry: signed.expiry, created_at: now, checked_at: null,
      health: null, price: null, owed: null, liquidation_price: null, held: 0, sold: signed.sold, earned: signed.earned, repaid: signed.repaid, saying: "starting", events: [],
    };
    this.all.set(id, g);
    this.note(g, { kind: "started", text: `watching the loan until ${new Date(signed.expiry * 1000).toISOString().slice(0, 10)}` });
    await this.check(g);
    return g;
  }

  /** One pass over every active guard. Those far from trouble cost nothing: one price is read for all. */
  async pass(): Promise<void> {
    const active = this.active();
    if (active.length) {
      const price = await this.chain.poolPrice().catch(() => null); // unknown: read every loan in full
      const now = this.chain.now();
      for (const g of active) {
        const near = price === null || g.liquidation_price === null || price <= g.liquidation_price * GUARD.trigger * GUARD_LIMITS.near;
        if (near || now >= g.expiry || now >= (this.due.get(g.id) ?? 0)) await this.check(g);
        else Object.assign(g, { price, checked_at: Math.floor(now), health: g.health !== null && g.price ? (g.health * price) / g.price : g.health });
      }
    }
    this.lastPass = Math.floor(this.chain.now());
  }

  /** One check of a loan at a time: two at once (the minute's pass, and its owner opening the page) would both sell. */
  check(g: GuardRecord): Promise<void> {
    const running = this.checking.get(g.id);
    if (running) return running;
    const mine = this.checkNow(g).finally(() => this.checking.delete(g.id));
    this.checking.set(g.id, mine);
    return mine;
  }

  /** Read one loan in full and do what has to be done, one confirmed step at a time. */
  private async checkNow(g: GuardRecord): Promise<void> {
    try {
      for (let i = 0; i < 4 && (await this.step(g)); i++);
      this.due.set(g.id, this.chain.now() + GUARD_LIMITS.fullReadEvery);
    } catch (e) {
      // not the end of it: tried again at the next pass
      this.note(g, { kind: "error", text: String((e as Error)?.message ?? e).slice(0, 240) });
    }
    await this.save();
  }

  /** True when something was done and the loan has to be looked at again. */
  private async step(g: GuardRecord): Promise<boolean> {
    const rule = await this.chain.guardRule(g.account, g.rule);
    if (rule === "absent") {
      this.note(g, { kind: "cancelled", text: "the owner took the rule off the account" });
      Object.assign(g, { status: "cancelled", saying: "Stopped by its owner" });
      return false;
    }
    const now = this.chain.now();
    const [loan, h, settled] = await Promise.all([
      this.chain.loan(g.account), this.chain.holdings(g.account, g.series), now >= g.expiry ? this.chain.settled(g.expiry) : Promise.resolve(null),
    ]);
    if (now < g.expiry) g.held = h.held;
    const usdc = loan?.debts[0];
    const view: GuardView = {
      now, expiry: g.expiry, loan, owed: usdc?.amount ?? 0, factor: usdc?.factor ?? 1, price: loan?.price ?? 0, liquidating: loan?.liquidating ?? false,
      held: h.held, sellable: Math.min(h.held, rule.maxSize - rule.sold), balance: h.usdc, settled: settled !== null,
      // the contract counts the payout of all it was given; the owner may have sold some of it himself
      available: Math.min(rule.available, rule.earned - rule.repaid + (settled === null ? 0 : Math.max(0, g.strike - settled) * g.held)),
    };
    Object.assign(g, {
      checked_at: Math.floor(now), sold: rule.sold, earned: rule.earned, repaid: rule.repaid, owed: view.owed, price: loan?.price ?? g.price,
      health: loan ? health(loan, loan.price) : null, liquidation_price: loan ? liquidationPrice(loan) : null,
    });
    const s = guardStep(view);
    if (s.do === "wait") {
      g.saying = s.why;
      return false;
    }
    if (s.do === "end") {
      this.note(g, { kind: "ended", text: s.why });
      Object.assign(g, { status: "ended", saying: s.why });
      return false;
    }
    const facts = { health: g.health ?? undefined, price: view.price };
    if (s.do === "repay") {
      const amount = r7(s.usdc);
      const r = await this.chain.repayLoan(g.account, g.rule, amount, s.close);
      this.note(g, { kind: "repaid", text: `repaid ${amount.toFixed(4)} USDC${s.close ? " and closed the liquidation" : ""}: ${s.why}`, tx: r.hash, usdc: amount, ...facts });
      return true;
    }
    if (view.price > rule.trigger) {
      g.saying = `${s.why}, but XLM is above the price its owner allows a sale at`;
      return false;
    }
    return this.sell(g, view, s, facts);
  }

  private async sell(g: GuardRecord, v: GuardView, s: Extract<GuardStep, { do: "sell" }>, facts: { health?: number; price: number }): Promise<boolean> {
    const ask = async (size: number) =>
      (await this.chain.quote({ instrument: { type: "Put", legs: [g.series] }, side: "sell_long", size: fixed(size), taker: g.account })).winner;
    const refuse = (text: string) => {
      this.note(g, { kind: "refused", text, ...facts });
      g.saying = text;
      return false;
    };
    // a first quote for all of it gives the price of one unit, a second one is for what is really sold
    const whole = await ask(v.sellable);
    if (!whole) return refuse(`${s.why}, and no maker buys the put back right now`);
    const size = r7(sizeToSell(s.usdc, Number(whole.premium) / v.sellable, v.sellable));
    const best = size === v.sellable ? whole : await ask(size);
    if (!best) return refuse(`${s.why}, and no maker buys ${fixed(size)} XLM of the put back right now`);
    const premium = Number(best.premium);
    if (premium < leastPremium(g.strike, v.price, size)) return refuse(`${s.why}, but the best bid (${premium.toFixed(4)} USDC) is under the least the contract accepts`);
    const r = await this.chain.sellCover(g.account, g.rule, best);
    this.note(g, { kind: "sold", text: `sold ${fixed(size)} XLM of the put to ${best.makerName} for ${premium.toFixed(4)} USDC: ${s.why}`, tx: r.hash, usdc: premium, size, ...facts });
    return true;
  }
}
