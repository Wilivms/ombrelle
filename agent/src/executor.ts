// One executor cycle per active policy: read state, plan, request RFQs from
// every maker for every candidate series, pick the best quote within budget,
// fill through the smart account under rules A/B/C, and log every decision
// with its reason, including which maker won and against whom.
import type { Chain } from "./chainio.ts";
import { SimulationError } from "./chainio.ts";
import type { MakerQuote } from "../../shared/src/rfq.ts";
import { chooseFloor, floorHorizon, freeAt, periodBudget, pickBest, plan, premiumUsedAt, rollFits, sizeUsedAt, spentLastWeek, type Offer } from "./planner.ts";
import { isFixed } from "./policy.ts";
import type { Decision, PolicyRecord, Store } from "./store.ts";
import { GRID_DEFAULTS, gridExpiries, listUntil } from "../../shared/src/grid.ts";
import { TARGET } from "../../shared/src/runway.ts";

/** Nothing is bought that expires after the services stop settling (shared/src/grid.ts). */
export const LIST_UNTIL = listUntil(TARGET);
/**
 * A fixed floor waits this long for the keeper to list the expiry its grid will list (right after a deploy the
 * month-end Fridays can be minutes to an hour away), rather than fixing a shorter floor. After that it uses what is listed.
 */
export const LISTING_WAIT = 3 * 3600;

/** The last expiry the keeper's grid lists on or before `last` (null: none). */
export const gridTarget = (now: number, last: number) => gridExpiries(now, { ...GRID_DEFAULTS, until: last }).at(-1) ?? null;

const fmtSize = (x: number) => x.toFixed(7).replace(/\.?0+$/, "");
const iso = (t: number) => new Date(t * 1000).toISOString();
/** policy id -> unix time before which the agent does not retry (on-chain period budget full) */
export const backoff = new Map<string, number>();
const RETRY_AFTER_UNKNOWN = 3600;
/** A covered call is never sold for less than this fraction of the reference model's value (mid × size). */
export const SELL_MIN_OF_MODEL = 0.7;

export async function runPolicy(chain: Chain, store: Store, rec: PolicyRecord): Promise<Decision[]> {
  const now = chain.now();
  const out: Decision[] = [];
  const log = (d: Omit<Decision, "ts" | "policy">) => {
    const full = { ts: Math.floor(chain.now()), policy: rec.id, ...d } as Decision;
    store.log(full);
    out.push(full);
  };
  let p = rec.policy;
  if (now >= p.end) {
    store.update(rec.id, { status: "ended" });
    log({ kind: "ended", reason: `policy end ${new Date(p.end * 1000).toISOString()} reached; open positions settle at their own expiry` });
    return out;
  }
  // the owner took the agent's rule off the account (maybe before the RPC showed it to /cancel): stop for good
  const ruleGone = await chain.ruleState(rec.account, rec.rules.market).then((x) => x === "absent", () => false);
  if (ruleGone) {
    store.update(rec.id, { status: "cancelled" });
    log({ kind: "cancelled", reason: `market rule ${rec.rules.market} is no longer on the account: the owner revoked the agent; open positions settle at their own expiry` });
    return out;
  }
  const [spot, bal, inst, series, positions] = await Promise.all([
    chain.spot(p.asset), chain.balances(rec.account), chain.installed(rec.account, rec.rules.market), chain.series(p.asset), chain.positions(rec.account),
  ]);
  // a fixed floor waits for the expiry the grid will list before it fixes or buys anything shorter (a floor to a chosen
  // date has its own series and never buys another)
  if (isFixed(p) && p.floorDate == null) {
    const last = floorHorizon(p.end, inst.maxExpiry, LIST_UNTIL);
    const want = gridTarget(now, last);
    const have = Math.max(0, ...series.filter((s) => s.kind === "put" && s.expiry <= last).map((s) => s.expiry));
    const since = p.fixedSince ?? p.start;
    if (want !== null && have < want && now - since < LISTING_WAIT) {
      log({ kind: "skip", reason: `fixed floor: waiting for the keeper to list ${iso(want)} (last listed ${have ? iso(have) : "none"}); a shorter floor is used only after ${iso(since + LISTING_WAIT)}` });
      store.update(rec.id, { last_run_at: new Date(now * 1000).toISOString() });
      return out;
    }
  }
  // a fixed floor migrated from a rolling policy has no strike yet: it is chosen once, now, and kept
  if (isFixed(p) && p.floorStrike == null) {
    const f = chooseFloor(series, spot, p.putStrikePct!, now, floorHorizon(p.end, inst.maxExpiry, LIST_UNTIL));
    if (!f) {
      log({ kind: "skip", reason: `fixed floor: no listed put at or below ${(p.putStrikePct! * 100).toFixed(0)} % of spot ${spot} expiring by ${iso(floorHorizon(p.end, inst.maxExpiry, LIST_UNTIL))}; the floor will be chosen when one is listed` });
      store.update(rec.id, { last_run_at: new Date(now * 1000).toISOString() });
      return out;
    }
    p = { ...p, floorStrike: f.strike, floorExpiry: f.expiry };
    store.update(rec.id, { policy: p });
    rec.policy = p;
    log({ kind: "floor", reason: `fixed floor chosen: ${f.strike} USD per ${p.asset} (${((f.strike / spot) * 100).toFixed(1)} % of spot ${spot}) on ${p.size} ${p.asset}, to ${iso(f.expiry)}; it never moves` });
  }
  // fills the indexer has not ingested yet still count as positions
  const seen = new Set(positions.map((x) => x.openTx));
  const since = isFixed(p) ? (p.fixedSince ?? 0) : 0;
  const pending = store.fills(rec.id).filter((d) => d.tx && !seen.has(d.tx) && d.ts > now - 600 && d.ts >= since && d.chosen && d.leg);
  // a policy counts only the positions its own fills opened: several policies can share one account.
  // A fixed floor migrated from rolling counts only its own fills since then (the old 5-day puts are not the floor).
  const mine = new Set(store.fills(rec.id).filter((d) => d.tx && d.ts >= since).map((d) => d.tx!));
  const merged = [
    ...positions.filter((x) => mine.has(x.openTx)),
    ...pending.map((d) => ({ id: `pending:${d.tx!.slice(0, 8)}`, instrument: d.leg!.type as any, asset: p.asset, expiry: d.chosen!.expiry, size: d.leg!.size, takerSide: d.leg!.side, strike: d.chosen!.strike, openTx: d.tx! })),
  ];
  // a fixed floor holds until the latest floor put it owns (strike at or above the floor): what floor_until shows.
  // A refloor clears it; the next cycle sets it again from what is held.
  if (isFixed(p) && p.floorStrike != null) {
    const held = merged.filter((x) => x.instrument === "Put" && x.takerSide === "buy" && x.expiry > now && x.strike >= p.floorStrike! - 1e-9);
    const until = held.length ? Math.max(...held.map((x) => x.expiry)) : undefined;
    if (until !== undefined && until !== p.floorExpiry) {
      p = { ...p, floorExpiry: until };
      store.update(rec.id, { policy: p });
      rec.policy = p;
    }
  }
  const assetLimit = inst.assets.find((a) => a.asset === p.asset);
  const pl = plan({
    policy: p, now, spot, series, positions: merged, maxExpiry: inst.maxExpiry,
    maxSizePerFill: assetLimit?.maxSizePerFill ?? 0, xlmFree: bal.XLM, listUntil: LIST_UNTIL,
  });
  for (const s of pl.skipped) log({ kind: "skip", reason: s });

  const budget = periodBudget(inst, p.asset, now);
  const fills = store.fills(rec.id).filter((d) => d.chosen && d.leg).map((d) => ({ ts: d.ts, side: d.leg!.side, premium: d.chosen!.premium }));
  // fixed floor: premium paid by this policy's puts since it became fixed, against its total budget
  const spentTotal = () => fills.filter((f) => f.side === "buy" && f.ts >= since).reduce((a, f) => a + f.premium, 0);
  for (const leg of pl.legs) {
    const legInfo = { side: leg.side, type: leg.type, size: leg.size };
    // the account's on-chain size window is shared by all its policies: wait rather than be rejected (#12)
    const until = backoff.get(rec.id) ?? 0;
    const free = freeAt(budget, leg.size, now);
    if (now < until || free === null || free > now) {
      const at = Math.max(until, free ?? now + RETRY_AFTER_UNKNOWN);
      // (no backoff here: the window is re-read from chain every cycle, so a resized rule applies at once)
      log({ kind: "skip", reason: `${leg.reason}: waiting for the on-chain period budget (${sizeUsedAt(budget, now)} of ${budget.cap} ${p.asset} used in the account's 7-day window${free === null ? `; ${leg.size} is over the cap` : ""}), next try ${iso(at)}`, leg: legInfo });
      continue;
    }
    // keep expiries whose next roll still fits the window; if none does, the longest one frees it soonest.
    // A fixed floor does not roll: its one series is kept.
    const fitting = leg.fixed ? leg.candidates : leg.candidates.filter((s) => rollFits(budget, leg.size, now, s.expiry));
    const longest = [...leg.candidates].sort((a, b) => b.expiry - a.expiry).slice(0, 1);
    const candidates = fitting.length ? fitting : longest;
    const budgetNote = fitting.length === leg.candidates.length ? "" : fitting.length ? `; ${leg.candidates.length - fitting.length} shorter expiries dropped (next roll would not fit the period budget)` : "; no expiry lets the next roll fit the period budget, taking the longest";
    const alternatives: NonNullable<Decision["alternatives"]> = [];
    const offers: (Offer & { q: MakerQuote; why: string })[] = [];
    // every candidate series is quoted by every maker (in parallel per series)
    for (const s of candidates) {
      const base = { series: s.id, expiry: s.expiry, strike: s.strike };
      try {
        const agg = await chain.quote({ instrument: { type: leg.type, legs: [s.id] }, side: leg.side, size: fmtSize(leg.size), taker: rec.account });
        const quotes = agg.quotes.map((q) => ({ maker: q.makerName, premium: Number(q.premium) }));
        const dropped = agg.dropped.map((d) => ({ maker: d.makerName, kind: d.kind, reason: d.reason.slice(0, 160) }));
        if (agg.winner) {
          const premium = Number(agg.winner.premium);
          offers.push({ series: s, premium, q: agg.winner, why: agg.why });
          alternatives.push({ ...base, premium, maker: agg.winner.makerName, quotes, dropped });
        } else {
          // the makers' own reasons, e.g. "series_cap" or "series_cap,too_close_to_expiry"
          const reasons = [...new Set(agg.dropped.map((d) => (d.kind === "rejected" ? d.reason.split(":")[0] : d.kind)))].join(",") || "no_maker";
          alternatives.push({ ...base, premium: null, error: reasons, quotes, dropped });
        }
      } catch (e) {
        alternatives.push({ ...base, premium: null, error: String((e as Error).message).slice(0, 120) });
      }
    }
    // budget: the policy's weekly premium budget, then the on-chain caps (also enforced on-chain)
    const spent = spentLastWeek(fills, now);
    const spentOnChain = premiumUsedAt(budget, now); // every policy of the account
    // a sale must fetch a fair price: bids far under the reference model's value are refused, whoever the maker is
    let sellable = offers;
    if (leg.side === "sell" && offers.length) {
      const refused: string[] = [];
      sellable = [];
      for (const o of offers) {
        const mid = await chain.modelValue(p.asset, o.series.id, o.series.expiry).catch((e) => String((e as Error)?.message ?? e).slice(0, 100));
        if (typeof mid === "string") refused.push(`series ${o.series.id}: no reference value (${mid})`);
        else if (o.premium < mid * leg.size * SELL_MIN_OF_MODEL)
          refused.push(`series ${o.series.id}: best bid ${o.premium.toFixed(7)} USDC (${o.q.makerName}) is under ${SELL_MIN_OF_MODEL * 100} % of the model value ${(mid * leg.size).toFixed(7)} USDC`);
        else sellable.push(o);
      }
      if (!sellable.length) {
        log({ kind: "refused_price", reason: `${leg.reason}: not selling, every bid is too low: ${refused.join("; ")}`, leg: legInfo, alternatives });
        continue;
      }
    }
    const total = p.maxPremiumTotal ?? p.maxPremiumPerWeek;
    const withinPolicy = (o: Offer) => (leg.fixed ? spentTotal() + o.premium <= total + 1e-9 : spent + o.premium <= p.maxPremiumPerWeek);
    const affordable = leg.side === "sell" ? sellable : offers.filter((o) => o.premium <= inst.maxPremiumPerFill && withinPolicy(o) && spentOnChain + o.premium <= inst.maxPremiumPerPeriod);
    const best = pickBest(leg, affordable, now);
    if (!best) {
      const why = !offers.length ? "no quote for any candidate expiry"
        : leg.fixed ? `the quote is over budget (best ${Math.min(...offers.map((o) => o.premium)).toFixed(4)} USDC; spent ${spentTotal().toFixed(4)} of the ${total} USDC total, per-fill cap ${inst.maxPremiumPerFill}, on-chain ${spentOnChain.toFixed(4)} of ${inst.maxPremiumPerPeriod} in the window); the floor is not lowered to make it cheaper`
        : `every quote is over budget (spent ${spent.toFixed(4)} of ${p.maxPremiumPerWeek} USDC this week, per-fill cap ${inst.maxPremiumPerFill})`;
      log({ kind: "no_quote", reason: `${leg.reason}: ${why}`, leg: legInfo, alternatives });
      continue;
    }
    const chosen = {
      series: best.series.id, expiry: best.series.expiry, strike: best.series.strike, premium: best.premium, nonce: best.q.quote.nonce.toString(),
      maker: best.q.makerName, maker_address: best.q.quote.maker, why_maker: best.why,
    };
    const perDay = (o: Offer) => (o.premium / Math.max((o.series.expiry - now) / 86400, 1 / 24)).toFixed(4);
    const reason = leg.fixed
      ? `${leg.reason}; ${best.premium} USDC paid once (${(spentTotal() + best.premium).toFixed(4)} of the ${total} USDC total budget); maker: ${best.why}`
      : `${leg.reason}${budgetNote}; best of ${offers.length} series: ${leg.side === "buy" ? "lowest" : "highest"} premium per day (${perDay(best)} USDC/day, ${best.premium} USDC to ${new Date(best.series.expiry * 1000).toISOString()}); maker: ${best.why}`;
    try {
      const r = await chain.fill(rec.account, rec.rules, best.q);
      log({ kind: "fill", reason, leg: legInfo, chosen, alternatives, tx: r.hash, via: r.via, status: r.status });
      if (leg.side === "buy") fills.push({ ts: now, side: "buy", premium: best.premium });
      budget.entries.push({ at: now, size: leg.size, premium: leg.side === "buy" ? best.premium : 0, asset: p.asset });
      backoff.delete(rec.id);
    } catch (e) {
      if (e instanceof SimulationError && (e.errors ?? []).some((x: any) => x.code === 12 || x.code === 14)) {
        // period budget used by another fill meanwhile: retry once the window frees up
        const f = freeAt(budget, leg.size, now);
        backoff.set(rec.id, f !== null && f > now ? f : now + RETRY_AFTER_UNKNOWN);
      }
      if (e instanceof SimulationError) log({ kind: "rejected", reason: `on-chain rejection: ${(e.errors ?? []).map((x: any) => `${x.contract.slice(0, 6)}#${x.code}`).join(", ") || e.message.slice(0, 200)}`, leg: legInfo, chosen, alternatives });
      else log({ kind: "error", reason: String((e as Error).message).slice(0, 300), leg: legInfo, chosen, alternatives });
    }
  }
  store.update(rec.id, { last_run_at: new Date(now * 1000).toISOString() });
  return out;
}

export async function runAll(chain: Chain, store: Store) {
  for (const rec of store.list().filter((r) => r.status === "active")) {
    try {
      await runPolicy(chain, store, rec);
    } catch (e) {
      store.log({ ts: Math.floor(chain.now()), policy: rec.id, kind: "error", reason: `cycle failed: ${String((e as Error).message).slice(0, 300)}` });
    }
  }
}

/**
 * Runs `cycle` one at a time. Asked for while one is running (a policy just signed), another follows at once: dropped,
 * the owner's first trade waited for the next round, up to five minutes later.
 */
export function oneAtATime(cycle: () => Promise<void>, failed: (e: unknown) => void): () => Promise<void> {
  let running = false;
  let again = false;
  return async () => {
    again = true;
    if (running) return;
    running = true;
    try {
      while (again) {
        again = false;
        await cycle().catch(failed);
      }
    } finally {
      running = false;
    }
  };
}

/**
 * Move an account's running rolling put policies to a fixed floor (the demo account, DECISIONS E19). Same policy
 * ids and rules; the total budget is what the weekly budget allowed over the weeks left, the strike is chosen at the
 * next cycle (90 % of spot by default, the policy's own level otherwise) and never moves after that. Puts already
 * bought by the rolling policy are kept and settle as usual, but they are not the floor. Idempotent.
 */
export function migrateToFixed(store: Store, account: string, now: number): string[] {
  const done: string[] = [];
  for (const rec of store.list(account)) {
    const p = rec.policy;
    if (!["active", "paused"].includes(rec.status) || p.strategy === "covered_call_weekly" || isFixed({ ...p }) || now >= p.end) continue;
    const weeks = Math.max(1, Math.ceil((p.end - now) / (7 * 86_400)));
    const total = Math.round(p.maxPremiumPerWeek * weeks * 100) / 100;
    store.update(rec.id, { policy: { ...p, mode: "fixed", maxPremiumTotal: total, maxPremiumPerWeek: total, fixedSince: Math.floor(now) } });
    store.log({ ts: Math.floor(now), policy: rec.id, kind: "migrated", reason: `rolling 5-day puts replaced by one put with a fixed floor to the last listed expiry before ${iso(p.end)}; total budget ${total} USDC (the old ${p.maxPremiumPerWeek} USDC a week × ${weeks} weeks left); puts already held settle as usual` });
    done.push(rec.id);
  }
  return done;
}

/**
 * Operator: set a fixed floor's total budget (off-chain; the on-chain rule still caps what the account can pay).
 * Never below what the policy has already paid since it became fixed; the strike and the dates do not change.
 */
export function setTotal(store: Store, id: string, total: number, now: number, why: string) {
  const rec = store.get(id);
  if (!rec || !isFixed(rec.policy)) throw new Error("not a fixed-floor policy");
  const p = rec.policy;
  const spent = store.fills(id).filter((d) => d.leg?.side === "buy" && d.ts >= (p.fixedSince ?? 0)).reduce((a, d) => a + (d.chosen?.premium ?? 0), 0);
  if (!(total >= spent) || !Number.isFinite(total)) throw new Error(`total must be at least the ${spent.toFixed(7)} USDC already paid`);
  const t = Math.round(total * 1e7) / 1e7;
  store.update(id, { policy: { ...p, maxPremiumTotal: t, maxPremiumPerWeek: t } });
  store.log({ ts: Math.floor(now), policy: id, kind: "migrated", reason: `total budget set by the operator from ${p.maxPremiumTotal} to ${t} USDC: ${why}; strike ${p.floorStrike} and dates unchanged` });
  return store.get(id)!;
}

/**
 * Operator repair: restart a fixed floor's expiry choice, keeping its strike. Fills before now no longer count as the
 * floor (they stay and settle as usual) and their premium no longer counts against the total; the on-chain window still
 * counts it. Used once, for the demo account's floors that were fixed before the keeper had listed the long expiries.
 */
export function refloor(store: Store, id: string, now: number, why: string) {
  const rec = store.get(id);
  if (!rec || !isFixed(rec.policy)) throw new Error("not a fixed-floor policy");
  const p = rec.policy;
  const spent = store.fills(id).filter((d) => d.leg?.side === "buy" && d.ts >= (p.fixedSince ?? 0)).reduce((a, d) => a + (d.chosen?.premium ?? 0), 0);
  const total = Math.max(0, Math.round(((p.maxPremiumTotal ?? 0) - spent) * 1e7) / 1e7);
  store.update(id, { policy: { ...p, fixedSince: Math.floor(now), floorExpiry: undefined, maxPremiumTotal: total, maxPremiumPerWeek: total } });
  store.log({ ts: Math.floor(now), policy: id, kind: "migrated", reason: `floor expiry chosen again (strike ${p.floorStrike} kept): ${why}; ${spent.toFixed(7)} USDC already paid comes off the total, now ${total} USDC; puts already held settle as usual` });
  return store.get(id)!;
}
