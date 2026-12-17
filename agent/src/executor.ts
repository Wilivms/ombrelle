// One executor cycle per active policy: read state, plan, request RFQs from
// every maker for every candidate series, pick the best quote within budget,
// fill through the smart account under rules A/B/C, and log every decision
// with its reason, including which maker won and against whom.
import type { Chain } from "./chainio.ts";
import { SimulationError } from "./chainio.ts";
import type { MakerQuote } from "../../shared/src/rfq.ts";
import { pickBest, plan, spentLastWeek, type Offer } from "./planner.ts";
import type { Decision, PolicyRecord, Store } from "./store.ts";

const fmtSize = (x: number) => x.toFixed(7).replace(/\.?0+$/, "");

export async function runPolicy(chain: Chain, store: Store, rec: PolicyRecord): Promise<Decision[]> {
  const now = chain.now();
  const out: Decision[] = [];
  const log = (d: Omit<Decision, "ts" | "policy">) => {
    const full = { ts: Math.floor(chain.now()), policy: rec.id, ...d } as Decision;
    store.log(full);
    out.push(full);
  };
  const p = rec.policy;
  if (now >= p.end) {
    store.update(rec.id, { status: "ended" });
    log({ kind: "ended", reason: `policy end ${new Date(p.end * 1000).toISOString()} reached; open positions settle at their own expiry` });
    return out;
  }
  const [spot, bal, inst, series, positions] = await Promise.all([
    chain.spot(p.asset), chain.balances(rec.account), chain.installed(rec.account, rec.rules.market), chain.series(p.asset), chain.positions(rec.account),
  ]);
  // fills the indexer has not ingested yet still count as positions
  const seen = new Set(positions.map((x) => x.openTx));
  const pending = store.decisions(rec.id, 50).filter((d) => d.kind === "fill" && d.tx && !seen.has(d.tx) && d.ts > now - 600 && d.chosen && d.leg);
  const merged = [
    ...positions,
    ...pending.map((d) => ({ id: `pending:${d.tx!.slice(0, 8)}`, instrument: d.leg!.type as any, asset: p.asset, expiry: d.chosen!.expiry, size: d.leg!.size, takerSide: d.leg!.side, strike: d.chosen!.strike, openTx: d.tx! })),
  ];
  const assetLimit = inst.assets.find((a) => a.asset === p.asset);
  const pl = plan({
    policy: p, now, spot, series, positions: merged, maxExpiry: inst.maxExpiry,
    maxSizePerFill: assetLimit?.maxSizePerFill ?? 0, xlmFree: bal.XLM,
  });
  for (const s of pl.skipped) log({ kind: "skip", reason: s });

  const fills = store.decisions(rec.id, 1000).filter((d) => d.kind === "fill" && d.chosen && d.leg).map((d) => ({ ts: d.ts, side: d.leg!.side, premium: d.chosen!.premium }));
  for (const leg of pl.legs) {
    const legInfo = { side: leg.side, type: leg.type, size: leg.size };
    const alternatives: NonNullable<Decision["alternatives"]> = [];
    const offers: (Offer & { q: MakerQuote; why: string })[] = [];
    // every candidate series is quoted by every maker (in parallel per series)
    for (const s of leg.candidates) {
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
    const affordable = leg.side === "sell" ? offers : offers.filter((o) => o.premium <= inst.maxPremiumPerFill && spent + o.premium <= Math.min(p.maxPremiumPerWeek, inst.maxPremiumPerPeriod));
    const best = pickBest(leg, affordable, now);
    if (!best) {
      const why = !offers.length ? "no quote for any candidate expiry" : `every quote is over budget (spent ${spent.toFixed(4)} of ${p.maxPremiumPerWeek} USDC this week, per-fill cap ${inst.maxPremiumPerFill})`;
      log({ kind: "no_quote", reason: `${leg.reason}: ${why}`, leg: legInfo, alternatives });
      continue;
    }
    const chosen = {
      series: best.series.id, expiry: best.series.expiry, strike: best.series.strike, premium: best.premium, nonce: best.q.quote.nonce.toString(),
      maker: best.q.makerName, maker_address: best.q.quote.maker, why_maker: best.why,
    };
    const perDay = (o: Offer) => (o.premium / Math.max((o.series.expiry - now) / 86400, 1 / 24)).toFixed(4);
    const reason = `${leg.reason}; best of ${offers.length} series: ${leg.side === "buy" ? "lowest" : "highest"} premium per day (${perDay(best)} USDC/day, ${best.premium} USDC to ${new Date(best.series.expiry * 1000).toISOString()}); maker: ${best.why}`;
    try {
      const r = await chain.fill(rec.account, rec.rules, best.q);
      log({ kind: "fill", reason, leg: legInfo, chosen, alternatives, tx: r.hash, via: r.via, status: r.status });
      if (leg.side === "buy") fills.push({ ts: now, side: "buy", premium: best.premium });
    } catch (e) {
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
