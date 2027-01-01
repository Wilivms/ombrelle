/** Loans: borrow USDC against XLM on our Blend pool, and let a put repay the loan before it is liquidated (docs/loan-guard.md). */
import demo from "../../../deployments/testnet-loan-demo.json";
import replay from "../../../docs/data/replay-loans.json";
import { ApiError, post, Unconfirmed } from "../api.ts";
import { REPO, txUrl } from "../config.ts";
import { day, esc, num, price, shortDay, strike, usd, utcTime } from "../format.ts";
import { GUARD, health, liquidationPrice, type Loan } from "../loan.ts";
import {
  AGENT,
  closeLoan,
  covers,
  guardsOf,
  heldCover,
  myLoan,
  openLoan,
  POOL,
  startGuard,
  type Cover,
  type Guard,
} from "../loans.ts";
import { readOffers, readSize } from "../options.ts";
import type { PoolLoan } from "../../../shared/src/blendpool.ts";
import { live } from "../store.ts";
import { $, link, paint, parasol, tell } from "../ui.ts";
import { refresh, session } from "../wallet/session.ts";
import { hasAgent, type AgentWallet } from "../wallet/types.ts";
import { button, facts, locks } from "./protect.ts";
import { readable } from "./trade.ts";
import { openWallet } from "./wallet.ts";

/** The faucet gives 20 XLM: the loan it allows is small, and works the same. */
const typed = { xlm: "15", fall: 26 };
let date = 0; // expiry chosen for the put
let to = 0; // "what if XLM falls to", USD; 0: not touched yet
let busy = "";
let error = "";
/** guards taken off the account in this tab: the agent may take a moment to see it */
const stopped = new Set<string>();
/** what was read for the connected account; null until then */
let mine: { account: string; loan: PoolLoan | null; guard: Guard | null } | null = null;

const now = () => Date.now() / 1000;
/** USDC lent on this much XLM for the loan to be liquidated `fall` % lower. */
const lends = (xlm: number, fall: number) => xlm * live.spot.XLM * (1 - fall / 100) * POOL.xlm * POOL.usdc;
const draftLoan = (): (Loan & { usdc: number }) | null => {
  const xlm = readSize(typed.xlm);
  if (typeof xlm !== "number") return null;
  const usdc = Math.floor(lends(xlm, typed.fall) * 100) / 100;
  return { xlm, weight: POOL.xlm, debt: usdc / POOL.usdc, other: 0, usdc };
};

/** XLM's price on a line, from the liquidation up: where the put starts paying, where the pool would sell. */
function ruler(l: Loan, spot: number, put?: { strike: number }) {
  const liq = liquidationPrice(l);
  if (liq === null) return "";
  const [lo, hi] = [Math.min(liq, spot) * 0.72, Math.max(spot, put?.strike ?? 0) * 1.08];
  const x = (p: number) => Math.max(0, Math.min(100, ((p - lo) / (hi - lo)) * 100)).toFixed(2);
  return `<div class="ruler" role="img" aria-label="XLM is at ${price("XLM", spot)}. ${put ? `The put pays under ${strike("XLM", put.strike)}. ` : ""}The loan is liquidated under ${price("XLM", liq)}."><div class="track">${put ? `<i class="put" style="width:${x(put.strike)}%"></i>` : ""}<i class="liq" style="width:${x(liq)}%"></i></div><span class="at" style="left:${x(spot)}%"><b>${price("XLM", spot)}</b>now</span><span class="at low" style="left:${x(liq)}%"><b>${price("XLM", liq)}</b>liquidated</span></div>`;
}
/** What a fall to the slider's price does, with and without the put. */
function story(l: Loan, c: Cover): string {
  const alone = health(l, to);
  const pays = c.size * Math.max(0, c.put.strike - to);
  const after = health(l, to, pays / POOL.usdc);
  if (pays <= 0) return `At ${price("XLM", to)}, the loan is healthy and the put isn't needed.`;
  const kept = after === Infinity ? "the whole loan is repaid" : `the loan is healthy again, at ${after.toFixed(2)}`;
  return alone >= 1
    ? `At ${price("XLM", to)}, the loan still holds alone. The put is worth at least ${usd(pays)} USDC.`
    : `At ${price("XLM", to)}, the pool sells your XLM. With the put: it is worth at least <b>${usd(pays)} USDC</b>, and once it repays, ${kept}.`;
}
function whatIf(l: Loan, c: Cover) {
  const [lo, hi] = [liquidationPrice(l)! * 0.5, live.spot.XLM];
  if (!to || to > hi || to < lo) to = liquidationPrice(l)! * 0.9;
  return `<div class="whatif"><label for="lsTo">If XLM falls to…</label><input type="range" id="lsTo" min="${lo.toFixed(5)}" max="${hi.toFixed(5)}" step="0.0005" value="${to.toFixed(5)}" /><output id="lsStory">${story(l, c)}</output></div>`;
}

/** The loan and cover on screen: the account's own, or the one being typed. */
function current(): { loan: Loan | null; options: Cover[]; chosen: Cover | null } {
  const loan = mine?.loan ?? draftLoan();
  const options = loan ? covers(live.series, loan, now()) : [];
  return {
    loan,
    options,
    chosen: options.find((c) => c.put.expiry === date) ?? options[Math.min(1, options.length - 1)] ?? null,
  };
}

function drawForm() {
  const el = $("#lsLoan");
  const spot = live.spot.XLM;
  const { loan, chosen } = current();
  const guard = mine?.guard;
  if (mine?.loan) {
    const l = mine.loan;
    const h = health(l, l.price);
    const held = guard?.status === "active" ? { strike: guard.strike } : (heldCover(session.positions, l, now()) ?? chosen?.put);
    const usdc = session.balances?.USDC ?? 0;
    const owed = l.debts[0].amount;
    return paint(
      el,
      `<h2>Your loan, on testnet</h2>${ruler(l, l.price, held ?? undefined)}${facts([
        ["Posted", `${num(Math.round(l.xlm * 100) / 100)} XLM`],
        ["Owed", `${usd(owed)} USDC`],
        ["Health", `${h.toFixed(3)}, liquidated under 1`],
      ])}${button("close", usdc >= owed ? "Repay it all and take the XLM back" : `Repay needs ${usd(owed - usdc)} USDC more`, true).replace(/>/, usdc >= owed && !busy ? ">" : " disabled>")}`,
    );
  }
  const d = loan as ReturnType<typeof draftLoan>;
  paint(
    el,
    `<h2>The loan</h2><div class="two2"><div><label for="ls-xlm">XLM you post</label><div class="size"><input id="ls-xlm" inputmode="decimal" value="${esc(typed.xlm)}" /><span class="mute">XLM</span></div></div><div><label for="ls-fall">It can fall by</label><div class="size"><input id="ls-fall" type="number" inputmode="numeric" min="10" max="60" step="1" value="${typed.fall}" /><span class="mute">%</span></div></div></div>${
      d
        ? `${ruler(d, spot, chosen?.put)}${chosen ? whatIf(d, chosen) : ""}`
        : `<p class="mute">An amount above zero is enough.</p>`
    }`,
  );
}

const TRUST = [
  "It repays this loan, only with money the put earned",
  "It can't use your own USDC, move your XLM, or borrow",
  "It sells the put only when XLM nears your liquidation price",
];

function drawSlip() {
  const el = $("#lsSlip");
  const fail = error ? `<p class="err" role="alert">${esc(error)}</p>` : "";
  if (busy)
    return paint(
      el,
      `<div class="done" style="padding:40px 0"><div class="spin">${parasol(88)}</div><p style="margin-top:18px;font-weight:600" role="status">${esc(busy)}</p></div>`,
    );
  const w = session.wallet;
  const { loan, options, chosen } = current();
  const guard = mine?.guard;
  if (guard?.status === "active") return paint(el, running(guard) + fail);

  const steps: string[] = [];
  const d = mine?.loan ? null : draftLoan();
  const head = mine?.loan ? "Now cover it" : "One put, one guard";
  if (loan && !chosen)
    return paint(
      el,
      `<h3 aria-level="2">${head}</h3><p class="mute">${liquidationPrice(loan)! >= live.spot.XLM ? "XLM is already under this loan's liquidation price." : "No listed put covers this loan today. Try a fall between 10 and 40 %."}</p>${fail}`,
    );
  if (!loan || !chosen) return paint(el, `<h3 aria-level="2">${head}</h3>${locks(TRUST)}${fail}`);

  const ready = mine?.loan ? heldCover(session.positions, mine.loan, now()) : null;
  const tabs = ready
    ? ""
    : `<div class="tabs" role="group" aria-label="Covered until" style="margin-bottom:14px">${options.map((c) => `<button type="button" data-date="${c.put.expiry}" aria-pressed="${c === chosen}">${shortDay(c.put.expiry)}</button>`).join("")}</div>`;
  const rows: [string, string][] = ready
    ? [
        ["Your put", `${num(ready.size)} XLM at ${strike("XLM", ready.strike)}`],
        ["Until", day(ready.expiry)],
      ]
    : [
        ["The put", `${num(chosen.size)} XLM at ${strike("XLM", chosen.put.strike)}`],
        ["Costs about", `${usd(chosen.cost)} USDC`],
        ["Share of the debt", `${((chosen.cost / (loan.debt * POOL.usdc)) * 100).toFixed(1)} %`],
      ];
  if (!w)
    steps.push(
      button("connect", "Connect to try it"),
      `<p class="note">With a passkey account: Touch ID or your phone. We send the test XLM and USDC.</p>`,
    );
  else if (!hasAgent(w))
    steps.push(
      `<p class="err">The guard is a rule in a passkey account's smart contract, which other wallets don't have.</p>`,
      button("connect", "Switch to a passkey account"),
    );
  else if (d) {
    const short = (session.balances?.XLM ?? 0) < d.xlm;
    steps.push(
      button("open", `Borrow ${usd(d.usdc)} USDC`).replace(/>/, short ? " disabled>" : ">"),
      `<p class="note">${short ? `This account holds ${num(Math.floor(session.balances?.XLM ?? 0))} XLM.` : "One signature, no fee. The put comes next."}</p>`,
    );
  } else
    steps.push(
      button("guard", ready ? "Sign the guard" : "Buy the put and sign the guard"),
      `<p class="note">${ready ? "One signature. This uses the put you already hold: if the guard sells it for the loan, its floor goes too." : "Two signatures: the put, then the guard's one rule."}</p>`,
    );
  paint(el, `<h3 aria-level="2">${head}</h3>${tabs}${facts(rows)}${locks(TRUST)}<div>${fail}${steps.join("")}</div>`);
}

const KIND: Record<string, string> = {
  sold: "Sold part of the put",
  repaid: "Repaid the loan",
  started: "Started",
  refused: "Waiting",
  error: "Trying again",
  ended: "Finished",
  cancelled: "Stopped",
};
const events = (list: { at: number; kind: string; tx?: string; usdc?: number; text: string }[]) =>
  `<ul class="evs">${list
    .map(
      (e) =>
        `<li><b>${KIND[e.kind] ?? esc(e.kind)}${e.usdc ? `, ${usd(e.usdc)} USDC` : ""}</b>${e.tx ? link(txUrl(e.tx), e.tx.slice(0, 6)) : "<span></span>"}<small>${shortDay(e.at)}, ${utcTime(e.at * 1000)}${/refused|error/.test(e.kind) ? `. ${esc(e.text)}` : ""}</small></li>`,
    )
    .join("")}</ul>`;

function running(g: Guard) {
  // the agent's last word can be ten minutes old: the loan itself was just read
  const repaid = mine?.loan === null;
  return `<h3 aria-level="2">The guard is on</h3><div class="st ok" style="margin-bottom:14px"><i></i>${repaid ? "The loan is repaid: nothing left to guard" : esc(g.saying.replace(/^./, (c) => c.toUpperCase()))}</div>${facts(
    [
      ["Until", day(g.expiry)],
      ["Put left", `${num(Math.floor(g.held))} XLM at ${strike("XLM", g.strike)}`],
      ["Repaid so far", `${usd(g.repaid)} USDC`],
    ],
  )}${events(g.events.slice(-4).reverse())}${button("stop", "Stop the guard", true)}<p class="note">${repaid ? "" : "It looks at your loan every minute. "}Stopping it leaves you the put.</p>`;
}

// ------------------------------------------------------------------ what happens on a click
async function read() {
  const w = session.wallet;
  if (!hasAgent(w)) return void (mine = null);
  const [loan, guards] = await Promise.all([myLoan(w.address), guardsOf(w.address).catch(() => [] as Guard[])]);
  if (session.wallet !== w) return;
  mine = { account: w.address, loan, guard: guards.find((g) => g.status === "active" && !stopped.has(g.id)) ?? null };
}
const say = (text: string) => ((busy = text), draw(), tell(text));
async function doing(work: (w: AgentWallet) => Promise<void>) {
  const w = session.wallet;
  if (!hasAgent(w) || busy) return;
  error = "";
  try {
    await work(w);
    await Promise.all([refresh(), read()]);
  } catch (e) {
    error = readable(e);
    if (e instanceof Unconfirmed) await read().catch(() => {});
  }
  busy = "";
  draw();
}

const borrow = () =>
  doing(async (w) => {
    const d = draftLoan();
    if (!d) return;
    say("Preparing the loan");
    await w.call(openLoan(w.address, d.xlm, d.usdc), say);
    tell("The loan is open.");
  });

const guardIt = () =>
  doing(async (w) => {
    const loan = mine?.loan;
    const { chosen } = current();
    if (!loan) return;
    let put = heldCover(session.positions, loan, now());
    if (!put) {
      if (!chosen) return;
      say("Asking every maker");
      const ask = {
        instrument: { type: "Put" as const, legs: [chosen.put.id] },
        side: "buy" as const,
        size: String(chosen.size),
      };
      const res = await post("/api/rfq", { ...ask, taker: w.address });
      const best = readOffers(res, { ...ask, worth: chosen.put.strike })[0];
      if (!best) throw new Error("No maker quotes this put right now. Try another date.");
      if (best.premium > chosen.cost * 1.15 + 0.01)
        throw new Error(`The price moved: ${usd(best.premium)} USDC now. Press again to take it.`);
      say("Signature 1 of 2: the put");
      await w.send(await post("/api/fill/prepare", { taker: w.address, quote: best.quote, signature: best.signature }), say);
      put = { series: chosen.put.id, strike: chosen.put.strike, expiry: chosen.put.expiry, size: chosen.size };
    }
    say("Sign the guard");
    const { rule } = await w.installGuard({
      agentSigner: AGENT,
      series: put.series,
      strike: put.strike,
      expiry: put.expiry,
      size: put.size,
      trigger: liquidationPrice(loan)! * GUARD.signedTrigger,
    });
    say("Starting the agent");
    remember(w.address, rule);
    await register(w.address, rule);
    dispatchEvent(new CustomEvent("ombrelle:open", { detail: 120 }));
    tell("The guard is on.");
  });

/** The rule is on the chain a moment before the agent's server sees it. */
async function register(account: string, rule: number) {
  for (let i = 0; ; i++) {
    try {
      await startGuard(account, rule);
      return forget();
    } catch (e) {
      if (i >= 6 || !(e instanceof ApiError)) throw e;
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
}
/** Signed but not started (the page was closed, a server was down): started at the next visit. */
const KEY = "ombrelle.guard";
const remember = (account: string, rule: number) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ account, rule }));
  } catch {
    /* private mode */
  }
};
const forget = () => {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* private mode */
  }
};
async function resume() {
  try {
    const left = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (left && left.account === session.wallet?.address && !mine?.guard) await register(left.account, left.rule).then(read);
  } catch {
    /* the next visit tries again */
  }
}

const stop = () =>
  doing(async (w) => {
    const g = mine?.guard;
    if (!g) return;
    say("Waiting for your passkey");
    await w.removeRule(g.rule);
    stopped.add(g.id);
    void startGuard(g.account, g.rule).catch(() => {}); // makes the agent look now, and see that it's over
    tell("The guard is off your account.");
  });
const close = () =>
  doing(async (w) => {
    const l = mine?.loan;
    if (!l) return;
    say("Preparing");
    await w.call(closeLoan(w.address, l, session.balances?.USDC ?? 0), say);
    tell("The loan is repaid, the XLM is back on your account.");
  });

// ------------------------------------------------------------------ what was proven
type Twin = (typeof demo.loans)[keyof typeof demo.loans] & {
  guard?: {
    earned: number;
    repaid: number;
    health: number | null;
    events: { at: number; kind: string; tx?: string; usdc?: number; text: string }[];
  };
  liquidation?: { percent: number; cost_usdc?: number; xlm_lost?: number; at: number };
  txs: Record<string, string>;
};
function drawTwins() {
  const all = demo.loans as unknown as Record<string, Twin | undefined>;
  const card = (title: string, t: Twin | undefined, how: string, big: string, small: string, list: string, bad = false) =>
    t
      ? `<li class="lay"><h3>${title}</h3><p class="mute">${how}</p><p class="big2 ${bad ? "bad" : ""}">${big}</p><p class="mute">${small}</p>${list}</li>`
      : "";
  const did = (t?: Twin) => events((t?.guard?.events ?? []).filter((e) => e.tx).slice(-4));
  const { guarded: g, alone: a, late: l } = all;
  const lost = a?.liquidation;
  paint(
    $("#lsTwins"),
    `<div class="head"><h2>The same loan, with and without</h2><p>Opened on 26 December 2026 with 800 XLM each, a hair above their liquidation price. No invented crash: XLM's real price decided. Every line is a transaction.</p></div><ul class="twins">${card(
      "With the guard",
      g,
      "It acts before the limit.",
      `${usd(g?.guard?.repaid ?? 0)} USDC`,
      "repaid by the put, collateral untouched",
      did(g),
    )}${card(
      "Alone",
      a,
      "Nobody is watching.",
      lost?.xlm_lost ? `−${num(Math.round(lost.xlm_lost))} XLM` : "Still open",
      lost?.cost_usdc ? `sold by the pool, ${usd(lost.cost_usdc)} USDC under their value` : "no liquidation yet",
      `<ul class="evs">${[
        ["liquidation_opened", "Liquidation opened"],
        ["liquidated", "Collateral sold"],
      ]
        .filter(([k]) => a?.txs[k])
        .map(([k, text]) => `<li><b>${text}</b>${link(txUrl(a!.txs[k]), a!.txs[k].slice(0, 6))}</li>`)
        .join("")}</ul>`,
      !!lost?.xlm_lost,
    )}${card(
      "With a late guard",
      l?.guard?.events.some((e) => /closed the liquidation/.test(e.text)) ? l : undefined,
      "The liquidation is already open when it arrives.",
      "Closed",
      "the put is sold and the repayment stops the liquidation",
      `<ul class="evs"><li><b>Liquidation opened</b>${l?.txs.liquidation_opened ? link(txUrl(l.txs.liquidation_opened), l.txs.liquidation_opened.slice(0, 6)) : ""}</li></ul>${did(l)}`,
    )}</ul>`,
  );
}
function drawPast() {
  const r = replay.rows.find((x) => x.fall === 26 && x.days === 14)!;
  paint(
    $("#lsPast"),
    `<div class="head"><h2>Since 2019, it would have saved most of them</h2></div><div class="lay past7"><div class="dots" role="img" aria-label="${r.liquidated_alone} loans liquidated alone, ${r.liquidated_guarded} with the guard">${`<i></i>`.repeat(r.liquidated_alone - r.liquidated_guarded)}${`<i class="x"></i>`.repeat(r.liquidated_guarded)}</div><div><h3>${r.liquidated_alone} loans liquidated alone. ${r.liquidated_guarded} with the put and the guard.</h3><p>One loan opened every day on XLM's real prices, ${num(r.loans)} in all, liquidated if XLM falls 26 % within 14 days. The put cost ${(r.cost * 100).toFixed(1)} % of the debt. Repaying that same amount on day one would have left ${r.prepaid} liquidated.</p><p class="mute">The option prices are our own model's: nobody traded XLM options then. <a class="tx" href="${REPO}/blob/main/docs/replay-loans.md" target="_blank" rel="noopener">Method and limits</a></p></div></div>`,
  );
}

function draw() {
  drawForm();
  drawSlip();
}
export function drawLoans() {
  const w = session.wallet;
  if (!busy) draw();
  drawTwins();
  drawPast();
  if (!busy && (mine?.account ?? null) !== (hasAgent(w) ? w.address : null)) {
    if (!hasAgent(w)) return void ((mine = null), draw());
    mine = { account: w.address, loan: null, guard: null }; // asked once
    void read()
      .then(resume)
      .then(
        () => !busy && draw(),
        () => {},
      );
  }
}

export function mountLoans() {
  const form = $("#lsLoan");
  form.oninput = (e) => {
    const input = e.target as HTMLInputElement;
    if (input.id === "ls-xlm") typed.xlm = input.value;
    if (input.id === "ls-fall") {
      const v = Math.round(Number(input.value));
      if (!(v >= 10 && v <= 60)) return;
      typed.fall = v;
    }
    if (input.id === "lsTo") {
      to = Number(input.value);
      const { loan, chosen } = current();
      if (loan && chosen) $("#lsStory").innerHTML = story(loan, chosen);
      return;
    }
    to = 0;
    error = "";
    const at = input.selectionStart;
    draw();
    const again = $<HTMLInputElement>(`#${input.id}`);
    again.focus();
    if (input.id === "ls-xlm" && at !== null) again.setSelectionRange(at, at);
  };
  form.onclick = (e) => {
    if ((e.target as Element).closest("[data-do=close]")) void close();
  };
  $("#lsSlip").onclick = async (e) => {
    const b = (e.target as Element).closest("button");
    if (b?.dataset.date) return void ((date = Number(b.dataset.date)), (error = ""), draw());
    const action = b?.dataset.do;
    if (action === "connect") return void ((await openWallet()) && drawLoans());
    if (action === "open") void borrow();
    if (action === "guard") void guardIt();
    if (action === "stop") void stop();
  };
  // the agent looks every minute: so does the page, while it is open on a loan
  setInterval(() => {
    if (document.hidden || busy || !mine?.loan || document.body.dataset.p !== "loans") return;
    void read().then(draw, () => {});
  }, 45_000);
}
