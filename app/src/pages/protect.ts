import { post } from "../api.ts";
import { txUrl } from "../config.ts";
import { day, esc, num, price, usd, type Asset } from "../format.ts";
import { withBudget } from "../options.ts";
import { live, type Policy } from "../store.ts";
import { $, link, paint, parasol, still, tell } from "../ui.ts";
import { refresh, session } from "../wallet/session.ts";
import { hasAgent, type AgentDraft } from "../wallet/types.ts";
import { readable } from "./trade.ts";
import { openWallet } from "./wallet.ts";

const EXAMPLES = [
  "Protect half my XLM until March",
  "Sell a covered call every week on 10 XLM, 5% above the price",
  "Hedge 0.002 BTC until January 31, max 1 USDC a week",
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
    max_premium_per_week: string;
  };
  /** what it costs today, from the makers; `covers` is null when nobody could price it */
  pricing?: {
    weekly_cost_usdc: string | null;
    weekly_income_usdc: string | null;
    budget_source: "stated" | "default";
    covers: boolean | null;
  };
  required_limits?: { trades: AgentDraft["trades"] };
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

const LOCK = `<svg width="20" height="22" viewBox="0 0 20 22" aria-hidden="true"><rect x="2" y="9" width="16" height="11" rx="3" fill="#0b2239"/><path d="M6 9V6a4 4 0 018 0v3" fill="none" stroke="#0b2239" stroke-width="2.4"/></svg>`;
const locks = (lines: string[]) => `<ul class="lock">${lines.map((x) => `<li>${LOCK}<span>${esc(x)}</span></li>`).join("")}</ul>`;
const facts = (rows: [string, string][]) =>
  `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
const button = (action: string, text: string, ghost = false) =>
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
  const pct = (x: number) => `${Math.round(x * 100)} % of the price, ${price(p.asset, spot * x)} today`;
  const rows: [string, string][] = [];
  if (p.put_strike_pct) rows.push(["Floor", pct(p.put_strike_pct)]);
  if (p.call_strike_pct) rows.push(["Sells at", pct(p.call_strike_pct)]);
  rows.push(["Runs until", day(p.end, { day: "numeric", month: "long", year: "numeric" })]);
  const { pricing } = answer;
  if (p.put_strike_pct) rows.push(["Weekly budget", `${usd(Number(p.max_premium_per_week))} USDC`]);
  if (p.put_strike_pct && pricing)
    rows.push([
      "Costs today",
      pricing.weekly_cost_usdc === null ? "No price right now" : `about ${usd(Number(pricing.weekly_cost_usdc))} USDC a week`,
    ]);
  if (p.call_strike_pct && pricing?.weekly_income_usdc)
    rows.push(["Earns today", `about ${usd(Number(pricing.weekly_income_usdc))} USDC a week`]);
  const short =
    pricing?.covers === false
      ? `<p class="err">At today's price this budget buys nothing: you would stay unprotected until prices fall.</p>${button("budget", `Set the budget to ${enough(pricing)} USDC`)}<div style="height:10px"></div>`
      : "";
  const what = p.put_strike_pct && p.call_strike_pct ? "puts and covered calls" : p.call_strike_pct ? "covered calls" : "puts";
  const name = p.call_strike_pct && !p.put_strike_pct ? "Sell weekly calls" : "Keep a floor";
  const limits = [`Can only trade ${p.asset} ${what}, up to ${num(size)} ${p.asset} a time`];
  if (p.put_strike_pct) limits.push("Can pay premiums to the market contract, nowhere else");
  if (p.call_strike_pct) limits.push("Can lock XLM in the market contract, nowhere else");
  limits.push("Stops on the end date, or when you revoke it");

  const w = session.wallet;
  const signatures = answer.required_limits!.trades.length + 1;
  const action = !w
    ? `${button("connect", "Connect to turn it on", !!short)}<p class="note">Worked out on the demo account's balance. Yours is read once you connect.</p>`
    : hasAgent(w)
      ? `${button("sign", short ? "Sign it as it is" : "Sign with passkey", !!short)}<p class="note">${signatures} signatures: what the agent may trade, and where your funds may go.</p>`
      : `<p class="err">The limits live in a passkey account's smart contract, which classic wallets don't have.</p>${button("switch", "Switch to a passkey account")}`;
  paint(
    el,
    `<h3 aria-level="2">${name} on ${num(size)} ${p.asset}</h3>${facts(rows)}${locks(limits)}<div>${short}${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}${action}</div>`,
  );
}

/** A weekly budget that covers today's cost, with 20 % to spare. */
const enough = (x: { weekly_cost_usdc: string | null }) => (Math.ceil(Number(x.weekly_cost_usdc) * 120) / 100).toFixed(2);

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
    asset: p.asset,
    trades: required_limits!.trades,
    size: Number(p.size),
    weeklyBudget: Number(p.max_premium_per_week),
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
    state = { name: "on", message: asked.answer.message, txs };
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
function statusOf(p: Policy): { ok: boolean; text: string } {
  const why = p.lastDecision?.reason ?? "";
  if (p.status === "paused") return { ok: false, text: "Paused" };
  const covered = why.match(/([\d.]+) of ([\d.]+) (\w+) already protected/);
  if (covered) return { ok: true, text: `Covered: ${num(Number(covered[1]))} of ${num(Number(covered[2]))} ${covered[3]}` };
  const call = why.match(/still open until (\d{4}-\d\d-\d\dT[\d:.]+Z)/);
  if (call) return { ok: true, text: `Call open until ${day(Date.parse(call[1]) / 1000)}` };
  if (p.lastDecision?.kind === "fill") return { ok: true, text: "Just traded" };
  if (/waiting for the on-chain period budget/.test(why)) return { ok: false, text: "Waiting: this week's limit is used" };
  if (p.lastDecision?.kind === "rejected") return { ok: false, text: "Stopped by its own limits" };
  if (p.lastDecision?.kind === "no_quote") return { ok: false, text: "Waiting for a price within budget" };
  if (p.lastDecision?.kind === "refused_price") return { ok: false, text: "Waiting: every bid is too low" };
  return { ok: true, text: why ? why.replace(CAP, (c) => c.toUpperCase()).slice(0, 90) : "Starting" };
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
    return `<li class="lay"><q>${esc(p.sentence)}</q><div class="st ${s.ok ? "ok" : "bad"}"><i></i>${esc(s.text)}</div><p class="sm mute" style="margin-top:6px">${num(p.size)} ${p.asset}, until ${day(p.end, { day: "numeric", month: "long" })}, up to ${usd(p.weeklyBudget)} USDC a week${own ? "" : ". Demo account"}</p>${stop}</li>`;
  };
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
    if (action === "budget" && state.name === "answer" && state.answer.pricing) {
      say().value = withBudget(say().value, enough(state.answer.pricing));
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
