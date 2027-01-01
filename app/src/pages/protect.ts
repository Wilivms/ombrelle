import { post } from "../api.ts";
import { txUrl } from "../config.ts";
import { day, esc, num, price, strike, usd, type Asset } from "../format.ts";
import { withBudget } from "../options.ts";
import { live, type Policy } from "../store.ts";
import { $, link, paint, parasol, still, tell } from "../ui.ts";
import { refresh, session } from "../wallet/session.ts";
import { hasAgent, type AgentDraft, type AgentLimits } from "../wallet/types.ts";
import { readable } from "./trade.ts";
import { openWallet } from "./wallet.ts";

const EXAMPLES = [
  "Protect half my XLM until March",
  "Sell a covered call every week on 10 XLM, 5% above the price",
  `I hold 0.002 BTC on an exchange. Protect it until ${new Date(Date.now() + 35 * 864e5).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}`,
];

/** The agent's answer to a sentence (POST /api/agent/intent). */
interface Answer {
  decision: "policy" | "clarify" | "refuse" | "invalid";
  message: string;
  problems?: string[];
  policy?: {
    id: string;
    account: string;
    strategy: string;
    asset: Asset;
    size: string;
    put_strike_pct: number | null;
    call_strike_pct: number | null;
    end: number;
  };
  /** the put of the end date: null for covered calls and after the last listable day */
  listing?: { status: "listed" | "reused" | "fallback"; expiry: number } | null;
  /** the put that keeps the floor: one strike, one expiry, paid once */
  protection?: {
    floor_usd: string;
    floor_pct_of_spot: string;
    holds_until: number;
    total_cost_usdc: string | null;
    /** days after the last expiry that can be bought today */
    uncovered: { rule: "tail_put" | "not_covered" } | null;
  } | null;
  /** what it costs today, from the makers; `covers` is null when nobody could price it */
  pricing?: {
    weekly_income_usdc: string | null;
    covers: boolean | null;
    /** no budget in the sentence: how the agent set one */
    default_budget?: { balance_usdc: string; capped_by_balance: boolean } | null;
  };
  required_limits?: AgentLimits;
  agent_signer?: string;
  rule_name?: string;
}
type State =
  | { name: "start" }
  | { name: "reading" }
  | { name: "answer"; answer: Answer; draft?: AgentDraft; error?: string }
  | { name: "failed"; message: string }
  | { name: "signing"; text: string }
  | { name: "on"; message: string; txs: string[] };
let state: State = { name: "start" };
const say = () => $<HTMLTextAreaElement>("#say");

const LONG = { day: "numeric", month: "long", year: "numeric" } as const;
const SHORT = { day: "numeric", month: "long" } as const;

/** The rule in one line, once it is signed. */
function summary({ policy: p, protection: floor, message }: Answer): string {
  if (!p) return message;
  const what = `${num(Number(p.size))} ${p.asset}`;
  const calls = p.call_strike_pct ? `It sells a covered call on ${what} every week.` : "";
  const put = floor
    ? `One put keeps ${what} above ${strike(p.asset, Number(floor.floor_usd))} USD until ${day(floor.holds_until, SHORT)}.`
    : "";
  return [put, calls].filter(Boolean).join(" ") || message;
}

const LOCK = `<svg width="20" height="22" viewBox="0 0 20 22" aria-hidden="true"><rect x="2" y="9" width="16" height="11" rx="3" fill="#0b2239"/><path d="M6 9V6a4 4 0 018 0v3" fill="none" stroke="#0b2239" stroke-width="2.4"/></svg>`;
export const locks = (lines: string[]) =>
  `<ul class="lock">${lines.map((x) => `<li>${LOCK}<span>${esc(x)}</span></li>`).join("")}</ul>`;
export const facts = (rows: [string, string][]) =>
  `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
export const button = (action: string, text: string, ghost = false) =>
  `<button class="btn${ghost ? " ghost" : ""}" data-do="${action}" style="width:100%">${text}</button>`;

function drawSlip() {
  const el = $("#slip");
  if (state.name === "start")
    return paint(
      el,
      `<h3 aria-level="2">One sentence, hard limits</h3>${locks(["It can only trade the options you asked for", "It can only pay the market contract, nowhere else", "It stops on the end date, or when you revoke it"])}<p class="mute">Your account's smart contract enforces these limits. The agent's key cannot go around them.</p>`,
    );
  if (state.name === "reading" || state.name === "signing") {
    const text = state.name === "reading" ? "Reading your sentence" : state.text;
    return paint(
      el,
      `<div class="done" style="padding:40px 0"><div class="spin">${parasol(88)}</div><p style="margin-top:18px;font-weight:600" role="status">${esc(text)}</p></div>`,
    );
  }
  if (state.name === "on")
    return paint(
      el,
      `<div class="done"><div style="display:grid;place-items:center">${parasol(104)}</div><h3 style="margin-top:18px;font-size:24px">The rule is on</h3><p class="mute" style="margin-bottom:16px">${esc(state.message)} It checks every five minutes, starting now.</p></div>${button("again", "Write another", true)}<p class="note">Signed on-chain: ${state.txs.map((tx) => link(txUrl(tx), tx.slice(0, 6))).join(", ")}</p>`,
    );

  if (state.name === "failed")
    return paint(
      el,
      `<h3 aria-level="2">The agent didn't answer</h3><p class="err" role="alert" style="margin-top:12px">${esc(state.message)}</p>${button("retry", "Try again")}`,
    );

  const { answer, error } = state;
  const p = answer.policy;
  if (answer.decision !== "policy" || !p) {
    const heading = { clarify: "One question first", refuse: "It can't do that", invalid: "Not possible as written", policy: "" }[
      answer.decision
    ];
    const problems = answer.problems?.length
      ? locks([]).replace("</ul>", `${answer.problems.map((x) => `<li><span></span><span>${esc(x)}</span></li>`).join("")}</ul>`)
      : "";
    return paint(
      el,
      `<h3 aria-level="2">${heading}</h3><p style="margin-bottom:16px">${esc(answer.message)}</p>${problems}${button("edit", "Change the sentence", true)}`,
    );
  }
  const size = Number(p.size);
  const spot = live.spot[p.asset];
  const rows: [string, string][] = [];
  const { pricing, protection: floor } = answer;
  const allowed = answer.required_limits!;
  const cost = floor?.total_cost_usdc ?? null;
  if (floor) {
    rows.push([
      "Floor",
      `${strike(p.asset, Number(floor.floor_usd))} USD, ${Math.round(Number(floor.floor_pct_of_spot))} % of today's price`,
    ]);
    rows.push(["Holds until", `${day(floor.holds_until, LONG)}, 08:00 UTC`]);
    rows.push(["Costs today", cost === null ? "No price right now" : `${usd(Number(cost))} USDC, paid once`]);
    rows.push(["Budget", `${usd(allowed.market_limits.max_premium_per_period)} USDC in all`]);
  }
  if (p.call_strike_pct) {
    rows.push([
      "Sells at",
      `${Math.round(p.call_strike_pct * 100 - 100)} % above, ${price(p.asset, spot * p.call_strike_pct)} today`,
    ]);
    rows.push(["Sells calls until", day(p.end, LONG)]);
  }
  if (p.call_strike_pct && pricing?.weekly_income_usdc)
    rows.push(["Earns today", `about ${usd(Number(pricing.weekly_income_usdc))} USDC a week`]);
  const missed =
    floor && answer.listing?.status === "fallback"
      ? `We couldn't add an option for ${day(answer.listing.expiry, SHORT)} just now, so this one is the closest. Try again in a minute for the exact date. `
      : "";
  const gap = floor?.uncovered
    ? `<p class="mute" style="margin-bottom:14px">${missed}${
        floor.uncovered.rule === "tail_put"
          ? `After it, until ${day(p.end, SHORT)}: another put at the same floor, if the budget left pays for it.`
          : `No floor from ${day(floor.holds_until, SHORT)} to ${day(p.end, SHORT)}: no option is listed that late.`
      }</p>`
    : "";
  const tooPoor = pricing?.default_budget?.capped_by_balance;
  const short =
    pricing?.covers === false && cost !== null
      ? (tooPoor
          ? `<p class="err">This costs more than the ${usd(Number(pricing.default_budget!.balance_usdc))} USDC on the account. Add USDC, or protect less.</p>${button("edit", "Change the sentence")}`
          : `<p class="err">This budget is below today's price: you would stay unprotected until it falls.</p>${button("budget", `Set the budget to ${enough(cost)} USDC`)}`) +
        `<div style="height:10px"></div>`
      : "";
  const what = p.put_strike_pct && p.call_strike_pct ? "puts and covered calls" : p.call_strike_pct ? "covered calls" : "puts";
  const name = p.call_strike_pct && !p.put_strike_pct ? "Sell weekly calls" : "Keep a floor";
  const limits = [`Can only trade ${p.asset} ${what}, up to ${num(size)} ${p.asset} a time`];
  if (p.put_strike_pct) limits.push("Can pay premiums to the market contract, nowhere else");
  if (p.call_strike_pct) limits.push("Can lock XLM in the market contract, nowhere else");
  limits.push("Stops on the end date, or when you revoke it");

  const w = session.wallet;
  const signatures = answer.required_limits!.trades.length + 1;
  // a put with no floor: nothing listed fits, and a signed rule would never buy
  const noPut = !!p.put_strike_pct && !floor;
  const action = noPut
    ? `<p class="err">No listed option fits this, so the agent would have nothing to buy. Try another date or amount.</p>${button("edit", "Change the sentence")}`
    : !w
      ? `${button("connect", "Connect to turn it on", !!short)}<p class="note">Worked out on the demo account's balance. Yours is read once you connect.</p>`
      : hasAgent(w)
        ? `${button("sign", short ? "Sign it as it is" : "Sign with passkey", !!short)}<p class="note">${signatures} signatures: what the agent may trade, and where your funds may go.</p>`
        : `<p class="err">The limits live in a passkey account's smart contract, which classic wallets don't have.</p>${button("switch", "Switch to a passkey account")}`;
  paint(
    el,
    `<h3 aria-level="2">${name} on ${num(size)} ${p.asset}</h3>${facts(rows)}${locks(limits)}<div>${gap}${short}${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}${action}</div>`,
  );
}

/** A budget that covers today's cost, with 10 % to spare while you sign. */
const enough = (cost: string | null) => (Math.ceil(Number(cost) * 110) / 100).toFixed(2);

async function read() {
  const sentence = say().value.trim();
  if (!sentence) return say().focus();
  const asked: State = { name: "reading" };
  state = asked;
  drawSlip();
  if (innerWidth <= 860) $("#slip").scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" }); // below the fold on a phone
  try {
    const account = hasAgent(session.wallet) ? session.wallet.address : undefined;
    const answer = await post<Answer>("/api/agent/intent", { sentence, account });
    if (state !== asked) return;
    state = { name: "answer", answer };
  } catch (e) {
    if (state !== asked) return;
    state = { name: "failed", message: readable(e) };
  }
  drawSlip();
  tell(state.name === "failed" ? state.message : state.answer.message);
}

/** The owner signs the agent's rules on their account, then the policy starts. */
async function sign() {
  if (state.name !== "answer" || !hasAgent(session.wallet)) return;
  const asked = state;
  const w = session.wallet;
  const { policy: p, required_limits, agent_signer, rule_name } = asked.answer;
  if (!p || p.account !== w.address) return read(); // drafted before connecting: read it again for this account
  if (!agent_signer || !rule_name) return;
  const draft = (asked.draft ??= {
    limits: required_limits!,
    end: p.end,
    agentSigner: agent_signer,
    ruleName: rule_name,
    installed: { rules: { market: -1, usdc: -1, xlm: -1 }, txs: [] },
  });
  const progress = (text: string) => ((state = { name: "signing", text }), drawSlip(), tell(text));
  try {
    progress("Preparing the limits");
    const { rules, txs } = await w.installRules(draft, progress);
    progress("Starting the agent");
    await post(`/api/agent/policies/${p.id}/activate`, { rules });
    state = { name: "on", message: summary(asked.answer), txs };
    dispatchEvent(new CustomEvent("ombrelle:open", { detail: 120 }));
    setTimeout(() => void refresh(), 12_000); // its first trade lands within seconds
    await refresh();
  } catch (e) {
    state = { ...asked, error: readable(e) };
  }
  drawSlip();
}

// ------------------------------------------------------------------ running rules
const CAP = /^(.)/;
const ISO = /\d{4}-\d\d-\d\dT[\d:.]+Z/g;
function statusOf(p: Policy): { ok: boolean; wait?: boolean; text: string } {
  const why = p.lastDecision?.reason ?? "";
  if (p.status === "paused") return { ok: false, text: "Paused" };
  const covered = why.match(/([\d.]+) of ([\d.]+) (\w+) already protected/);
  if (covered) return { ok: true, text: `Covered: ${num(Number(covered[1]))} of ${num(Number(covered[2]))} ${covered[3]}` };
  const held = why.match(/floor [\d.]+ USD held on ([\d.]+) of ([\d.]+) \w+ until (\d{4}-\d\d-\d\dT[\d:.]+Z)/);
  if (held)
    return {
      ok: true,
      text: `Floor held until ${day(Date.parse(held[3]) / 1000)}${Number(held[1]) < Number(held[2]) ? `, on ${num(Number(held[1]))} of ${num(Number(held[2]))}` : ""}`,
    };
  if (/fixed floor: waiting for the keeper to list/.test(why))
    return { ok: false, wait: true, text: "Waiting for its expiry to be listed" };
  if (p.lastDecision?.kind === "floor" || p.lastDecision?.kind === "migrated")
    return { ok: true, text: "Floor chosen, buying the put" };
  if (p.lastDecision?.kind === "activated") return { ok: true, text: "On, first check within minutes" };
  if (p.lastDecision?.kind === "cancelled") return { ok: false, text: "Revoked by its owner" };
  const call = why.match(/still open until (\d{4}-\d\d-\d\dT[\d:.]+Z)/);
  if (call) return { ok: true, text: `Call open until ${day(Date.parse(call[1]) / 1000)}` };
  if (p.lastDecision?.kind === "fill") return { ok: true, text: "Just traded" };
  if (/waiting for the on-chain period budget/.test(why))
    return { ok: false, wait: true, text: "Waiting: its limit for the period is used" };
  if (p.lastDecision?.kind === "rejected") return { ok: false, text: "Stopped by its own limits" };
  if (p.lastDecision?.kind === "no_quote") return { ok: false, wait: true, text: "Waiting for a price within budget" };
  if (p.lastDecision?.kind === "refused_price") return { ok: false, wait: true, text: "Waiting: every bid is too low" };
  return {
    ok: true,
    text: why
      ? why
          .replace(ISO, (d) => day(Date.parse(d) / 1000))
          .replace(CAP, (c) => c.toUpperCase())
          .slice(0, 90)
      : "Starting",
  };
}

let stopping = "";
let stoppingStep = "Revoking";
/** Rules already taken off, so that trying again after a refusal goes on from there. */
const removed = new Set<string>();
function drawPolicies() {
  const card = (p: Policy, own: boolean) => {
    const s = statusOf(p);
    const stop = own
      ? `<button class="btn ghost" data-stop="${p.id}" ${stopping ? "disabled" : ""}>${stopping === p.id ? stoppingStep : "Revoke"}</button>`
      : "";
    return `<li class="lay"><q>${esc(p.sentence)}</q><div class="st ${s.ok ? "ok" : s.wait ? "wait" : "bad"}"><i></i>${esc(s.text)}</div><p class="sm mute" style="margin-top:6px">${num(p.size)} ${p.asset}, ${p.floor === null ? "" : `floor ${strike(p.asset, p.floor)} USD, `}until ${day(p.end, SHORT)}${p.floor === null ? "" : `, up to ${usd(p.budget)} USDC ${p.budgetKind === "total" ? "in all" : "a week"}`}${own ? "" : ". Demo account"}</p>${stop}</li>`;
  };
  // folded on a phone, except when one of the rules is yours
  if (session.policies.length) $("#pol").parentElement!.querySelector(".fold")!.setAttribute("aria-expanded", "true");
  paint($("#pol"), [...session.policies.map((p) => card(p, true)), ...live.policies.map((p) => card(p, false))].join(""));
}

/** Take the agent's rules off the account: first the right to trade, then the right to pay the market. */
async function revoke(id: string) {
  const p = session.policies.find((x) => x.id === id);
  if (!p || !hasAgent(session.wallet)) return;
  const w = session.wallet;
  const rules = [p.rules.market, p.rules.usdc, p.rules.xlm].filter((r) => r >= 0);
  stopping = id;
  $("#polErr").hidden = true;
  try {
    for (const [i, rule] of rules.entries()) {
      stoppingStep = `Signature ${i + 1} of ${rules.length}`;
      drawPolicies();
      const key = `${p.account}:${rule}`;
      if (!removed.has(key)) await w.removeRule(rule);
      removed.add(key);
    }
    await post(`/api/agent/policies/${id}/cancel`);
    await refresh();
    tell("The rule is revoked.");
  } catch (e) {
    alertLine(readable(e));
  }
  stopping = "";
  drawPolicies();
}
function alertLine(text: string) {
  const el = $("#polErr");
  el.textContent = text;
  el.hidden = false;
}

// ------------------------------------------------------------------ page
export function mountProtect() {
  $("#eg").innerHTML = EXAMPLES.map((x) => `<button type="button">${esc(x)}</button>`).join("");
  say().value = EXAMPLES[0];
  $("#read").onclick = () => void read();
  $("#eg").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    say().value = b.textContent!;
    void read();
  };
  $("#pol").onclick = (e) => {
    const id = (e.target as Element).closest<HTMLElement>("[data-stop]")?.dataset.stop;
    if (id) void revoke(id);
  };
  $("#slip").onclick = async (e) => {
    const action = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (action === "sign") void sign();
    if (action === "retry") void read();
    if (action === "budget" && state.name === "answer" && state.answer.protection) {
      say().value = withBudget(say().value, enough(state.answer.protection?.total_cost_usdc ?? null));
      void read();
    }
    if (action === "edit") say().focus();
    if (action === "again") ((state = { name: "start" }), drawSlip(), say().focus());
    if (action === "switch" || action === "connect") {
      if ((await openWallet()) && hasAgent(session.wallet)) void read();
      else drawSlip();
    }
  };
}

export function drawProtect() {
  if (state.name !== "reading" && state.name !== "signing") drawSlip();
  drawPolicies();
}
