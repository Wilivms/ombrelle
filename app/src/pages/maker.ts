/** Become a market maker with one sentence: your vault, your rules, on a program we host (docs/api.md, /api/hosted). */
import { ApiError, get, post } from "../api.ts";
import { REPO, txUrl } from "../config.ts";
import { esc, usd, utcTime } from "../format.ts";
import {
  affordable,
  answerText,
  askedFor,
  BOND,
  isMaker,
  onCapital,
  packOf,
  toDeposit,
  trades,
  type MakerAnswer,
  type MakerStatus,
  type Preview,
  type Rules,
  type Sample,
} from "../maker.ts";
import { page } from "../router.ts";
import { $, link, paint, parasol, still, tell } from "../ui.ts";
import { refresh, session } from "../wallet/session.ts";
import type { Prepared } from "../wallet/types.ts";
import { button, facts, locks } from "./protect.ts";
import { readable } from "./trade.ts";
import { openWallet } from "./wallet.ts";

const EXAMPLES = [
  "Sell XLM protection with 150 USDC, up to 120 on one trade",
  "Sell BTC puts up to two weeks with 150 USDC, close to your own prices",
  "Buy covered calls on XLM with 100 USDC",
];

interface Offer {
  rules: Rules;
  capital: number;
  preview: Preview;
}
type State =
  | { name: "start" }
  | { name: "busy"; text: string }
  | { name: "words"; answer: MakerAnswer }
  | { name: "offer"; offer: Offer; error?: string; fit?: number }
  | { name: "on"; paused: boolean; txs: string[] }
  | { name: "failed"; message: string };
let state: State = { name: "start" };
/** the state may have changed while waiting for an answer */
const unchanged = (s: State) => (state as State) === s;
const say = () => $<HTMLTextAreaElement>("#mSay");

/** the connected account's maker, read from the chain by the gateway */
let mine: MakerStatus | null = null;
let working = "";
let problem = "";
let leftNote = "";

// ------------------------------------------------------------------ the slip
function priceTable(samples: Sample[], heading = "Its prices now, USDC") {
  if (!samples.length) return "";
  const rows = samples.slice(0, 4).map(packOf);
  return `<table class="mk"><thead><tr><th>${heading}</th><th>Yours</th><th>Ours</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td>${esc(r.what)}<small>${r.when}</small></td><td><b>${r.yours}</b></td><td>${r.reference}</td></tr>`)
    .join("")}</tbody></table>`;
}

function drawSlip() {
  const el = $("#mSlip");
  if (state.name === "start")
    return paint(
      el,
      `<h3 aria-level="2">Yours, on our program</h3>${locks(["The money sits in your own vault, in the market contract", "Only your signature changes the rules or takes money out", "Every option is fully backed: you can lose the vault, never more"])}<p class="mute">We host the program that answers price requests. Its key can sign quotes and nothing else.</p>`,
    );
  if (state.name === "busy")
    return paint(
      el,
      `<div class="done" style="padding:40px 0"><div class="spin">${parasol(88)}</div><p style="margin-top:18px;font-weight:600" role="status">${esc(state.text)}</p></div>`,
    );
  if (state.name === "failed")
    return paint(
      el,
      `<h3 aria-level="2">That didn't work</h3><p class="err" role="alert" style="margin-top:12px">${esc(state.message)}</p>${button("retry", "Try again")}`,
    );
  if (state.name === "on")
    return paint(
      el,
      `<div class="done"><div style="display:grid;place-items:center">${parasol(104)}</div><h3 style="margin-top:18px;font-size:24px">${state.paused ? "Your maker is paused" : "Your maker is open"}</h3><p class="mute" style="margin-bottom:16px">${state.paused ? "It answers nobody until you resume it." : "It answers price requests from now on. Follow it below."}</p></div>${button("see", "See my maker")}<p class="note">Signed on-chain: ${state.txs.map((tx) => link(txUrl(tx), tx.slice(0, 6))).join(", ")}</p>`,
    );
  if (state.name === "words") {
    const { answer } = state;
    const heading = answer.decision === "clarify" ? "One question first" : answer.decision === "refuse" ? "It can't do that" : "Not possible as written"; // prettier-ignore
    const problems = (answer.problems ?? []).map((x) => `<p style="margin-bottom:10px">${esc(x)}</p>`).join("");
    return paint(
      el,
      `<h3 aria-level="2">${heading}</h3><p style="margin-bottom:16px">${esc(answer.message)}</p><div>${problems}${button("edit", "Change the sentence", true)}</div>`,
    );
  }

  const { offer, error, fit } = state;
  const { rules: r, capital, preview } = offer;
  const change = isMaker(mine);
  const rows: [string, string][] = [
    ["Longest option", `${r.max_tenor_days} day${r.max_tenor_days === 1 ? "" : "s"}`],
    ["One quote uses", `up to ${usd(r.max_quote_usdc)} USDC`],
    ["In use at once", `up to ${usd(r.max_in_use_usdc)} USDC`],
  ];
  if (change) rows.push(["Most you can lose", `${usd(Number(mine!.max_loss_usdc))} USDC`]);
  else
    rows.push(
      ["To work with", `${usd(capital)} USDC`],
      ["Bond, back when you leave", `${usd(BOND)} USDC`],
      ["Most you can lose", `${usd(capital)} USDC`],
    );
  const warnings = preview.warnings.map((x) => `<p class="err">${esc(x.detail)}</p>`).join("");
  const note = change
    ? "One signature. Quotes under the old rules stop at once."
    : `You sign twice: the ${usd(toDeposit(capital, mine ?? { vault_usdc: "0", bond_usdc: "0" }))} USDC deposit, then the rules.`;
  const act = !session.wallet
    ? `${button("connect", "Connect to start it")}<p class="note">You get test USDC: ${BOND} for the bond and 200 to work with.</p>`
    : fit
      ? button("fit", `Start with ${usd(fit)} USDC instead`)
      : `${button("sign", change ? "Sign the new rules" : "Sign and start")}<p class="note">${note}</p>`;
  paint(
    el,
    `<h3 aria-level="2">${r.paused ? "Pause it" : trades(r)}</h3>${r.paused ? "" : facts(rows)}<div>${r.paused ? "" : priceTable(preview.samples)}${r.paused ? "" : warnings}${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}${act}</div>`,
  );
}

function set(next: State) {
  state = next;
  drawSlip();
  if (next.name === "busy") tell(next.text);
}

async function read() {
  const sentence = say().value.trim();
  if (!sentence) return say().focus();
  if (state.name === "busy") return;
  const asked: State = { name: "busy", text: "Reading your sentence" };
  set(asked);
  if (innerWidth <= 860) $("#mSlip").scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  try {
    const answer = await post<MakerAnswer>("/api/hosted/intent", { sentence, owner: session.wallet?.address });
    if (!unchanged(asked)) return;
    if (answer.decision === "rules" && answer.rules && answer.preview) {
      set({ name: "offer", offer: { rules: answer.rules, capital: answer.working_capital_usdc!, preview: answer.preview } });
      tell(answer.summary ?? answer.message);
    } else {
      set({ name: "words", answer });
      tell(answer.message);
    }
  } catch (e) {
    if (unchanged(asked)) set({ name: "failed", message: readable(e) });
  }
}

/** Prepare one market call, sign it, wait until it is on the ledger. */
async function act(body: Record<string, unknown>, progress: (text: string) => void): Promise<string> {
  const w = session.wallet!;
  return w.send(await post<Prepared>("/api/hosted/prepare", { owner: w.address, ...body }), progress);
}
const status = (owner: string) => get<MakerStatus>(`/api/hosted/makers/${owner}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sign() {
  if (state.name !== "offer" || !session.wallet) return;
  const { offer } = state;
  const owner = session.wallet.address;
  const txs: string[] = [];
  const progress = (text: string) => set({ name: "busy", text });
  try {
    progress("Reading your vault");
    let now = await status(owner);
    const { version } = await post<{ version: string }>("/api/hosted/makers", { owner, rules: offer.rules });
    // read again at each attempt: a deposit that went through is never asked twice
    const due = toDeposit(offer.capital, now);
    if (due > Number(now.balance_usdc)) {
      progress("Adding test USDC to work with");
      try {
        await post("/api/hosted/grant", { owner });
        for (let i = 0; i < 10 && due > Number(now.balance_usdc); i++) {
          await wait(1500);
          now = await status(owner);
        }
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 429)) throw e;
        console.warn("no working capital:", e.body?.error);
      }
      if (due > Number(now.balance_usdc)) {
        const most = affordable(Number(now.balance_usdc), now);
        mine = now;
        const has = `This needs ${usd(offer.capital + BOND)} USDC with the bond, and the account has ${usd(Number(now.balance_usdc) + Number(now.vault_usdc))}.`;
        return set({
          name: "offer",
          offer,
          error: most >= 1 ? has : `${has} Get test funds first: 100 USDC a day.`,
          fit: most >= 1 ? most : undefined,
        });
      }
    }
    if (due > 0) {
      progress("Signature 1 of 2: your deposit");
      txs.push(await act({ action: "deposit", amount: due.toFixed(2) }, () => {}));
    }
    progress(due > 0 ? "Signature 2 of 2: your rules" : "Sign your rules");
    for (let tries = 0; ; tries++) {
      try {
        txs.push(await act({ action: "join", version }, () => {}));
        break;
      } catch (e) {
        // the node that prepares the call may be a ledger behind the deposit
        if (tries >= 4 || !(e instanceof ApiError && e.body?.error === "bond_missing")) throw e;
        await wait(2500);
      }
    }
    progress(offer.rules.paused ? "Pausing it" : "Opening your maker");
    for (let i = 0; i < 25; i++) {
      mine = await status(owner).catch(() => mine);
      if (mine?.in_force?.version === version && mine.state !== "starting") break;
      await wait(2500);
    }
    leftNote = "";
    set({ name: "on", paused: offer.rules.paused, txs });
    tell(offer.rules.paused ? "Your maker is paused." : "Your maker is open.");
    if (!offer.rules.paused) dispatchEvent(new CustomEvent("ombrelle:open", { detail: 120 }));
  } catch (e) {
    set({ name: "offer", offer, error: readable(e) });
  }
  void refresh();
  drawMine();
}

/** The account can't pay for what was asked: the same rules on what it has. */
async function fit() {
  if (state.name !== "offer" || !state.fit) return;
  const capital = state.fit;
  const rules = onCapital(state.offer.rules, capital);
  set({ name: "busy", text: "Pricing it again" });
  try {
    const preview = await post<Preview>("/api/hosted/preview", { rules, working_capital_usdc: capital });
    set({ name: "offer", offer: { rules, capital, preview } });
  } catch (e) {
    set({ name: "failed", message: readable(e) });
  }
}

// ------------------------------------------------------------------ my maker
const STATE: Record<MakerStatus["state"], [boolean, string]> = {
  none: [false, "Not started"],
  not_joined: [false, "Closed"],
  starting: [true, "Opening, a few seconds"],
  live: [true, "Open, answering price requests"],
  paused: [false, "Paused"],
  elsewhere: [true, "Runs on your own program, not ours"],
};

function drawMine() {
  const el = $("#mine");
  const s = mine;
  const vault = Number(s?.vault_usdc ?? 0);
  // between the two signatures the deposit is in the vault and the maker doesn't exist yet: neither "Closed" nor to withdraw
  const opening = state.name === "busy" && !!s && !isMaker(s);
  if (!s || !session.wallet || opening || (!isMaker(s) && vault === 0 && !leftNote))
    return paint(
      el,
      `<div class="head intro"><h2>What a maker does</h2><p>Someone asks for a price. Your maker answers within a second and a half, against ours. If its price is the best, the trade settles against your vault and the premium is yours.</p></div>
<ul class="ct lay"><li><h3>You earn the premium</h3><p>Paid into your vault the moment the option is sold.</p></li><li><h3>You carry the risk</h3><p>If the price ends on the wrong side of the strike, your vault pays the buyer. That can cost more than the premiums earned.</p></li><li><h3>You can run your own program</h3><p>Any program that signs quotes can join, with the same bond.</p><a class="tx" href="${REPO}/blob/main/docs/MAKERS.md" target="_blank" rel="noopener">Read the guide</a></li></ul>`,
    );
  const [ok, text] = STATE[s.state];
  const busy = working ? "disabled" : "";
  const b = (id: string, label: string, ghost = true) =>
    `<button class="btn${ghost ? " ghost" : ""}" data-do="${id}" ${busy}>${working === id ? "Waiting for your signature" : label}</button>`;
  const rules = s.in_force?.rules;
  const inUse = Number(s.in_use_usdc ?? 0);
  const buttons = isMaker(s)
    ? (rules ? b(rules.paused ? "resume" : "pause", rules.paused ? "Resume" : "Pause", !rules.paused) : "") +
      b("leave", "Close and withdraw")
    : vault > 0
      ? b("withdraw", `Withdraw ${usd(vault)} USDC`, false)
      : "";
  const day = s.last_24h;
  const strip = [
    ["In the vault", `${usd(vault)} USDC`],
    ["Behind options sold", `${usd(inUse)} USDC`],
    ["Bond", `${usd(Number(s.bond_usdc))} USDC`],
    ["Asked, last 24 h", String(day.asked)],
    ["Won", `${day.won} of ${day.quoted}`],
  ];
  const quotes = s.recent_quotes.slice(0, 6);
  paint(
    el,
    `<div class="head"><div><h2>Your maker</h2><div class="st ${ok ? "ok" : "bad"}" style="margin-top:12px"><i></i>${text}${rules && !rules.paused ? `. ${trades(rules)}` : ""}</div></div><div class="mb">${buttons}</div></div>
${problem ? `<p class="err" role="alert">${esc(problem)}</p>` : ""}${leftNote ? `<p class="lay none" style="margin-bottom:24px">${esc(leftNote)}</p>` : ""}
<dl class="strip lay">${strip.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
${
  isMaker(s)
    ? `<div class="two" style="margin-top:24px"><div class="lay box"><h3>Its prices now</h3>${priceTable(s.samples, "Option, in USDC") || `<p class="mute" style="margin-top:12px">${rules?.paused ? "It quotes nothing while paused." : "No listed option fits its rules right now."}</p>`}</div>
<div class="lay box"><h3>Its last answers</h3>${
        quotes.length
          ? `<table class="mk"><thead><tr><th>Asked for</th><th>Time</th><th>Answer</th></tr></thead><tbody>${quotes.map((q) => `<tr><td>${esc(askedFor(q))}</td><td>${utcTime(q.at * 1000)}</td><td>${esc(answerText(q))}</td></tr>`).join("")}</tbody></table>`
          : `<p class="mute" style="margin-top:12px">Nobody has asked it yet. Each request goes to our three makers and a few others, picked at random.</p>`
      }</div></div>
<p class="sm" style="margin-top:18px;color:var(--dim)">Your rules and your funds, hosted by Ombrelle. To change its rules, write a new sentence above.</p>`
    : ""
}`,
  );
}

let reading = false;
async function readMine() {
  const w = session.wallet;
  if (!w) {
    mine = null;
    leftNote = problem = "";
    return drawMine();
  }
  if (reading || working) return;
  reading = true;
  const s = await status(w.address).catch(() => null);
  reading = false;
  if (session.wallet !== w || working) return;
  if (s) mine = s;
  drawMine();
}

async function manage(what: "pause" | "resume" | "leave" | "withdraw") {
  if (working || !mine || !session.wallet) return;
  const owner = session.wallet.address;
  working = what;
  problem = leftNote = "";
  drawMine();
  try {
    if (what === "pause" || what === "resume") {
      const rules = { ...mine.in_force!.rules, paused: what === "pause" };
      const { version } = await post<{ version: string }>("/api/hosted/makers", { owner, rules });
      await act({ action: "join", version }, () => {});
      for (let i = 0; i < 25; i++) {
        mine = await status(owner).catch(() => mine);
        if (mine?.in_force?.version === version && mine.state !== "starting") break;
        await wait(2500);
      }
    } else {
      const locked = Number(mine.in_use_usdc ?? 0);
      if (what === "leave") await act({ action: "leave" }, () => {});
      await act({ action: "withdraw", amount: "all" }, () => {});
      mine = await status(owner).catch(() => mine);
      leftNote =
        locked > 0
          ? `Withdrawn to your account. ${usd(locked)} USDC stays behind the options you sold. What isn't paid out comes back to you once they expire.`
          : "Withdrawn to your account. Your maker is closed.";
      state = { name: "start" };
      drawSlip();
    }
    tell(leftNote || "Done.");
  } catch (e) {
    problem = readable(e);
    mine = await status(owner).catch(() => mine);
  }
  working = "";
  drawMine();
  void refresh();
}

// ------------------------------------------------------------------ page
export function mountMaker() {
  $("#mEg").innerHTML = EXAMPLES.map((x) => `<button type="button">${esc(x)}</button>`).join("");
  say().value = EXAMPLES[0];
  $("#mRead").onclick = () => void read();
  $("#mEg").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    say().value = b.textContent!;
    void read();
  };
  $("#mSlip").onclick = async (e) => {
    const what = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (what === "sign") void sign();
    if (what === "fit") void fit();
    if (what === "retry") void read();
    if (what === "edit") say().focus();
    if (what === "see") $("#mine").scrollIntoView({ behavior: still ? "auto" : "smooth" });
    if (what === "connect" && (await openWallet())) {
      await readMine();
      drawSlip();
    }
  };
  $("#mine").onclick = (e) => {
    const what = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (what === "pause" || what === "resume" || what === "leave" || what === "withdraw") void manage(what);
  };
  setInterval(() => page() === "maker" && !document.hidden && session.wallet && void readMine(), 10_000);
}

export function drawMaker(fresh: boolean) {
  if (state.name !== "busy") drawSlip();
  drawMine();
  if (fresh || mine?.owner !== session.wallet?.address) void readMine();
}
