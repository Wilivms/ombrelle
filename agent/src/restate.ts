// A policy's message rebuilt from what it is now, not from what the model said when it was drafted: the floor, the
// put actually held, the date it holds until, the budget paid and left, and the days with no floor. Used by the
// operator when a policy's behaviour changed after it was signed (the rolling put policies moved to a fixed floor,
// DECISIONS E19), so no active policy keeps a message that contradicts its other fields. The owner's sentence is
// never touched.
import { isFixed } from "./policy.ts";
import { floorHorizon, ROLL_MIN_TENOR } from "./planner.ts";
import { uncoveredDays } from "./pricing.ts";
import type { Decision, PolicyRecord } from "./store.ts";
import { TARGET_ISO } from "../../shared/src/runway.ts";

const EPS = 1e-9;
const day = (t: number) => new Date(t * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const usd = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 7 });
const usdc = (x: number) => x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Room the account's on-chain market rule leaves for one more put of the policy's size after the floor's expiry. */
/** Why no expiry after `from` can cover the days to `end`: the service's last listing day, or expiries are at 08:00 UTC. */
export function noLaterExpiry(from: number, end: number, listUntil: number): string {
  if (listUntil < end) return `${day(from)} is the last expiry listed, because the service runs until ${day(Date.parse(TARGET_ISO) / 1000)} and lists nothing it could not settle and pay out by then`;
  return `expiries are at 08:00 UTC and the next one, on ${day(from + 86_400)}, is after the end date`;
}

export interface TailRoom {
  /** a fill of the policy's size fits the rule's size window then */
  sizeFits: boolean;
  /** premium the rule's window still allows then, USDC */
  premiumLeft: number;
}

export function restate(rec: PolicyRecord, decisions: Decision[], listUntil: number, tail?: TailRoom): string {
  const p = rec.policy;
  const A = p.asset;
  const external = A === "BTC" ? " Premium is paid in USDC from this account; Ombrelle can't verify BTC held elsewhere." : "";
  if (p.strategy === "covered_call_weekly") {
    return `Selling a covered call on ${usd(p.size)} XLM at a strike at least ${Math.round((p.callStrikePct! - 1) * 100)} % above the price, a new one each time the last expires (each at least ${ROLL_MIN_TENOR / 86400} days out), until ${day(p.end)}. The call is covered by XLM held in the account.`;
  }
  if (!isFixed(p)) {
    return `Buying puts on ${usd(p.size)} ${A} at ${Math.round(p.putStrikePct! * 100)} % of the price, each expiring at least ${ROLL_MIN_TENOR / 86400} days out, and a new one at the price of the day when one expires, until ${day(p.end)}. The floor moves with the price. Budget: ${usdc(p.maxPremiumPerWeek)} USDC a week.${external}`;
  }
  const K = p.floorStrike!;
  const since = p.fixedSince ?? 0;
  const buys = decisions.filter((d) => d.kind === "fill" && d.tx && d.leg?.side === "buy" && d.leg.type === "Put" && d.chosen && d.ts >= since);
  const spent = buys.reduce((a, d) => a + d.chosen!.premium, 0);
  const total = p.maxPremiumTotal!;
  const left = Math.max(0, total - spent);
  const until = p.floorExpiry;
  const floorPuts = until != null ? buys.filter((d) => d.chosen!.expiry === until && d.chosen!.strike >= K - EPS) : [];
  const parts = [`Protecting ${usd(p.size)} ${A} against a fall until ${day(p.end)} with a fixed floor of ${usd(K)} USD per ${A} (${usdc(K * p.size)} USD in all).`];
  if (until != null && floorPuts.length) {
    const held = floorPuts.reduce((a, d) => a + d.leg!.size, 0);
    const k = Math.min(...floorPuts.map((d) => d.chosen!.strike));
    const paid = floorPuts.reduce((a, d) => a + d.chosen!.premium, 0);
    const bought = day(Math.min(...floorPuts.map((d) => d.ts)));
    const on = held + EPS < p.size ? ` on ${usd(held)} of the ${usd(p.size)} ${A}` : "";
    parts.push(`The floor is held${on} until ${day(until)} 08:00 UTC by ${floorPuts.length === 1 ? "one put" : `${floorPuts.length} puts`} bought on ${bought} for ${usdc(paid)} USDC.`);
    if (Math.abs(k - K) >= EPS) parts.push(`The put is struck at ${usd(k)} USD, above the floor: ${usd(K)} is not listed on that expiry, so the agent took the nearest listed strike above it, and the put pays as soon as ${A} is below ${usd(k)}.`);
    parts.push("The floor never moves: the agent does not roll it to a lower strike.");
  } else {
    parts.push(`No put is held yet: the agent buys one at that strike to the last listed expiry on or before ${day(p.end)} once a maker quotes it within the budget. The floor never moves: the agent does not roll it to a lower strike.`);
  }
  parts.push(`Budget: ${usdc(total)} USDC in total for the puts; ${usdc(spent)} USDC paid, ${usdc(left)} USDC left.`);
  if (until != null && floorPuts.length) {
    const u = uncoveredDays(until, p.end, floorHorizon(p.end, p.end, listUntil));
    if (u?.rule === "not_covered")
      parts.push(`From ${day(until)} 08:00 UTC to the end date (${u.days} days) there is no floor: ${noLaterExpiry(until, p.end, listUntil)}.`);
    else if (u?.rule === "tail_put") {
      const room = !tail ? null : !tail.sizeFits ? "the account's on-chain limits leave no room for another put of this size" : tail.premiumLeft < 0.01 ? "the account's on-chain premium limit is used up" : left < 0.01 ? "the budget is used up" : null;
      parts.push(room
        ? `From ${day(until)} 08:00 UTC to the end date (${u.days} days) there is no floor: ${room}.`
        : `From ${day(until)} 08:00 UTC to the end date (${u.days} days) the agent buys a further put at the same strike once a later expiry is listed, up to ${day(Date.parse(u.tail_until_iso!) / 1000)}, if the ${usdc(Math.min(left, tail?.premiumLeft ?? left))} USDC left covers it; otherwise those days have no floor.`);
    }
  }
  return parts.join(" ") + external;
}
