/** "Try to cheat it", on the home page: five calls to the live contracts, no wallet needed (cheat.ts). */
import type { Trick, Verdict } from "../cheat.ts";
import { contractUrl, REPO } from "../config.ts";
import { day, esc, num, strike, usd } from "../format.ts";
import { defaultStrike, expiries, strikesFor } from "../options.ts";
import { live } from "../store.ts";
import { $, link, paint, parasol, still, tell } from "../ui.ts";
import { readable } from "./trade.ts";

const TRICKS: { id: Trick; name: string; does: string; busy: string; why: (f: Record<string, number>) => string }[] = [
  {
    id: "honest",
    name: "Buy at the signed price",
    does: "The honest trade, to compare",
    busy: "Getting a signed quote",
    why: (f) => `The quote is untouched: ${usd(f.price)} USDC. Signed by a buyer, this would open position ${num(f.position)}.`,
  },
  {
    id: "price",
    name: "Halve the price",
    does: "Edit the quote a maker signed",
    busy: "Editing a maker's quote",
    why: (f) =>
      `The maker signed for ${usd(f.price)} USDC and we sent ${usd(f.half)}. Its signature covers every number, so it no longer matches.`,
  },
  {
    id: "old",
    name: "Use an old quote",
    does: "Buy at last hour's price",
    busy: "Dating a quote one hour ago",
    why: () => "A quote is good for about 30 seconds. After that, nobody can use it against its maker.",
  },
  {
    id: "early",
    name: "Settle before the expiry",
    does: "Fix the final price while it suits you",
    busy: "Asking for the final price now",
    why: () => "Anyone can settle an expiry, but only once it has passed, on prices recorded around that time.",
  },
  {
    id: "agent",
    name: "Overspend as the agent",
    does: "Trade beyond what its owner signed",
    busy: "Trading as the demo account's agent",
    why: (f) =>
      `The owner allows ${num(f.limit)} XLM a trade and the agent asked for ${num(f.tried)}. The account refuses, whatever the AI was told.`,
  },
];

let chosen: Trick | "" = "";
type Result = { busy: string } | { verdict: Verdict } | { failed: string };
let result: Result | null = null;

/** The put the page opens on: a real, listed option. */
function target() {
  const dates = expiries(live.series, "XLM", Date.now() / 1000);
  const chain = strikesFor(live.series, "XLM", "protect", dates[Math.min(2, dates.length - 1)]);
  return chain.find((s) => s.strike === defaultStrike(chain, "protect", live.spot.XLM));
}

function draw() {
  $("#chl").innerHTML = TRICKS.map(
    (t) =>
      `<li><button type="button" data-t="${t.id}" aria-pressed="${t.id === chosen}"><b>${t.name}</b><small>${t.does}</small></button></li>`,
  ).join("");
  const el = $("#chr");
  const s = target();
  if (!result)
    return paint(
      el,
      `<h3>Pick a trick</h3><p class="mute">Each one is sent to the contracts running on testnet, as a simulation. They answer; nothing is signed or paid.</p>${s ? `<p class="note">On a real option: 1,000 XLM, floor at ${strike("XLM", s.strike)}, ${day(s.expiry)}.</p>` : ""}`,
    );
  if ("busy" in result)
    return paint(
      el,
      `<div class="done" style="padding:26px 0"><div class="spin">${parasol(76)}</div><p style="margin-top:16px;font-weight:600">${result.busy}</p></div>`,
    );
  if ("failed" in result)
    return paint(el, `<h3>No answer</h3><p class="err" role="alert" style="margin-top:12px">${esc(result.failed)}</p>`);
  const { verdict: v } = result;
  const t = TRICKS.find((x) => x.id === chosen)!;
  const expected = v.ok === (chosen === "honest");
  paint(
    el,
    `<div class="big ${v.ok ? "yes" : "no"}">${v.ok ? "Accepted" : "Refused"}</div><p>${expected ? t.why(v.facts) : "Not the answer we expected right now. The contract's own words are below."}</p><p class="note">${v.answer ? `The contract said <strong>${esc(v.answer)}</strong>. ` : ""}${link(contractUrl(v.contract), "See the contract")}, or ${link(`${REPO}/blob/main/app/src/cheat.ts`, "what we sent")}.</p>`,
  );
}

async function run(id: Trick) {
  const s = target();
  if (!s) return;
  chosen = id;
  const asked: Result = { busy: TRICKS.find((t) => t.id === id)!.busy };
  result = asked;
  draw();
  if (innerWidth <= 820) $("#chr").scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  let next: Result;
  try {
    const { attempt } = await import("../cheat.ts");
    next = { verdict: await attempt(id, s) };
  } catch (e) {
    next = { failed: readable(e) };
  }
  if (result !== asked) return; // another trick was picked meanwhile
  result = next;
  draw();
  tell("verdict" in next ? (next.verdict.ok ? "Accepted." : "Refused by the contract.") : "No answer.");
}

export function mountCheat() {
  $("#chl").onclick = (e) => {
    const id = (e.target as Element).closest("button")?.dataset.t as Trick | undefined;
    if (!id) return;
    void run(id);
    $(`#chl [data-t="${id}"]`).focus();
  };
}
/** The list doesn't depend on prices, the example does: drawn until a trick is running. */
export function drawCheat() {
  if (!result) draw();
}
