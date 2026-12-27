import { post } from "../api.ts";
import { expiryEvent } from "../calendar.ts";
import { txUrl } from "../config.ts";
import { day, esc, num, price, signed, strike, timeLeft, usd } from "../format.ts";
import { closeValue, contractLegs, INSTRUMENT, LABEL, readOffers, result, type Ask, type Position } from "../options.ts";
import { inMaker, isMaker } from "../maker.ts";
import { go } from "../router.ts";
import { live } from "../store.ts";
import { $, $$, link, paint, parasol, segmented, tell } from "../ui.ts";
import { onSession, refreshUntil, session } from "../wallet/session.ts";
import { readable } from "./trade.ts";
import { openWallet } from "./wallet.ts";

type Exit =
  | { name: "none"; error?: string }
  | { name: "asking" }
  | { name: "offer"; premium: number; maker: string; until: number; quote: unknown; signature: string; error?: string }
  | { name: "signing"; text: string };

const view = { who: "demo" as "mine" | "demo", chosen: null as "mine" | "demo" | null, id: "" };
let exit: Exit = { name: "none" };
/** Just signed: shown at once, until the indexer has it. */
let fresh: Position | null = null;
let freshIndexed = false;

export function showNew(p: Position) {
  fresh = p;
  freshIndexed = false;
  exit = { name: "none" };
  Object.assign(view, { who: "mine", chosen: "mine", id: p.id });
}

function rows(): Position[] {
  if (view.who === "demo") return live.demo ?? [];
  const mine = session.positions;
  if (!fresh) return mine;
  if (freshIndexed) return mine;
  // the fill can be indexed before its tokens: until the balance is there it looks sold, so keep showing the signed trade
  const indexed = mine.find((p) => p.tx === fresh!.tx && p.open);
  if (!indexed) return [fresh, ...mine.filter((p) => p.tx !== fresh!.tx)];
  freshIndexed = true;
  if (view.id === fresh.id) view.id = indexed.id;
  return mine;
}
const isFresh = (p: Position) => !!fresh && p.tx === fresh.tx && p.open;

// ------------------------------------------------------------------ words
const title = (p: Position) => {
  const k = strike(p.asset, p.strikes[0]);
  return {
    protect: `${num(p.size)} ${p.asset}, floor at ${k}`,
    earn: `${num(p.size)} ${p.asset}, sells at ${k}`,
    bet: `${num(p.size)} ${p.asset}, from ${k} to ${strike(p.asset, p.strikes[1] ?? 0)}`,
    fall: `${num(p.size)} ${p.asset}, from ${k} down to ${strike(p.asset, p.strikes[1] ?? 0)}`,
  }[p.strategy];
};
const kind = (p: Position) => `${p.asset} ${LABEL[p.strategy].option}`;
const expired = (p: Position) => p.expiry * 1000 <= Date.now();

function outlook(p: Position): string {
  if (expired(p)) return "Expired. The oracles set the final price at 08:00 UTC, then it pays by itself.";
  const away = (p.strikes[0] / live.spot[p.asset] - 1) * 100;
  const far = `${Math.abs(away).toFixed(1)} %`;
  if (p.strategy === "protect")
    return away > 0 ? `Paying now: ${p.asset} is under your floor.` : `Pays once ${p.asset} falls another ${far}`.concat(".");
  if (p.strategy === "earn")
    return away < 0
      ? `${p.asset} is above your price: it would sell there.`
      : `You keep the premium. Gains stop if ${p.asset} rises ${far}.`;
  if (p.strategy === "fall")
    return away > 0 ? `In the money, down to ${strike(p.asset, p.strikes[1])}.` : `Pays once ${p.asset} falls ${far}.`;
  return away < 0 ? `In the money, up to ${strike(p.asset, p.strikes[1])}.` : `Pays once ${p.asset} rises ${far}.`;
}
const NEW_TITLE = { protect: "You are covered", earn: "Premium received", bet: "Position open", fall: "Position open" };
function newLead(p: Position): string {
  const until = `${day(p.expiry)}, 08:00 UTC`;
  if (p.strategy === "protect")
    return `${num(p.size)} ${p.asset} protected below ${strike(p.asset, p.strikes[0])} until ${until}. If ${p.asset} ends lower, the difference is paid in USDC.`;
  if (p.strategy === "earn") return `${usd(p.premium)} USDC is yours. ${num(p.size)} ${p.asset} stays locked until ${until}.`;
  if (p.strategy === "fall")
    return `You gain if ${p.asset} ends below ${price(p.asset, p.strikes[0] - p.premium / p.size)} on ${day(p.expiry)}.`;
  return `You gain if ${p.asset} ends above ${price(p.asset, p.strikes[0] + p.premium / p.size)} on ${day(p.expiry)}.`;
}

// ------------------------------------------------------------------ drawings
/** Where the price stands against the strike; the coloured side is where the option is in play. */
function gauge(p: Position): string {
  const w = 382;
  const spot = live.spot[p.asset];
  const k = p.strikes[0];
  const reach = Math.max(Math.abs(k / spot - 1), 0.04) * 1.7;
  const [lo, hi] = [spot * (1 - reach), spot * (1 + reach)];
  const x = (v: number) => ((v - lo) / (hi - lo)) * w;
  const bars = 46;
  const step = w / bars;
  let out = "";
  for (let i = 0; i < bars; i++) {
    const v = lo + ((hi - lo) * (i + 0.5)) / bars;
    const on = p.strategy === "protect" || p.strategy === "fall" ? v <= k : v >= k;
    out += `<rect x="${(step * (i + 0.2)).toFixed(1)}" y="24" width="${(step * 0.6).toFixed(1)}" height="22" rx="${(step * 0.3).toFixed(1)}" fill="${on ? (p.strategy === "earn" ? "#d93a22" : "#1648c8") : "#d5dfe6"}"/>`;
  }
  const label = (v: number, y: number, text: string, weight: number) =>
    `<text x="${x(v)}" y="${y}" text-anchor="${x(v) < 60 ? "start" : x(v) > w - 60 ? "end" : "middle"}" font-size="14" fill="#0b2239" font-weight="${weight}">${text}</text>`;
  return `<svg viewBox="0 0 ${w} 74" role="img" aria-label="${p.asset} at ${price(p.asset, spot)}, strike ${strike(p.asset, k)}">${out}<rect x="${x(k) - 2}" y="18" width="4" height="34" rx="2" fill="#0b2239"/><circle cx="${x(spot)}" cy="35" r="8" fill="#ffd900" stroke="#0b2239" stroke-width="2"/>${label(k, 12, `strike ${strike(p.asset, k)}`, 600)}${label(spot, 70, `now ${price(p.asset, spot)}`, 400)}</svg>`;
}

const reminder = (p: Position) =>
  `data:text/calendar;charset=utf-8,${encodeURIComponent(
    expiryEvent({
      id: p.tx,
      title: `${title(p)}: ${kind(p)} expires`,
      details: `It settles by itself at 08:00 UTC. You can close it before that: https://ombrelle.vercel.app/#positions\n${txUrl(p.tx)}`,
      expiry: p.expiry,
    }),
  )}`;

function drawCard(p: Position | undefined) {
  const el = $("#card");
  if (!p) {
    const connected = !!session.wallet;
    const known = view.who === "demo" ? live.demo : session.read === "yes" || !connected;
    if (!known)
      return paint(
        el,
        view.who === "mine" && session.read === "failed"
          ? `<h3 aria-level="2">Your positions didn't load</h3><p class="mute" style="margin-top:8px">They are safe on-chain. This page tries again every minute.</p>`
          : `<h3 aria-level="2">Reading the positions</h3>`,
      );
    return paint(
      el,
      `<h3 aria-level="2">No option bought yet</h3><p class="mute" style="margin:8px 0 18px">A quote is only a price. Once you buy one, it shows up here, with what it is worth and a way out before expiry.</p><button class="btn" data-do="${connected ? "trade" : "connect"}" style="width:100%">${connected ? "Get quotes" : "Connect"}</button>`,
    );
  }
  const close = expired(p) ? null : closeValue(p, live.series);
  const gain = close && close.value > 0 ? result(p, close) : null;
  const facts: [string, string][] = [[p.strategy === "earn" ? "You received" : "You paid", `${usd(p.premium)} USDC`]];
  if (close)
    facts.push([
      p.strategy === "earn" ? "Costs to buy back" : "Worth now",
      close.value > 0 ? `${usd(close.value)} USDC` : "no maker is bidding",
    ]);
  if (gain !== null)
    facts.push(["Result so far", `<span class="${gain < -5e-5 ? "dn" : gain > 5e-5 ? "up" : ""}">${signed(gain)} USDC</span>`]);
  facts.push(["Time left", timeLeft(p.expiry)]);
  paint(
    el,
    `<h3 aria-level="2">${title(p)}</h3><p class="mute">${kind(p)} from ${esc(p.maker)}, ${day(p.expiry)}</p>${gauge(p)}<p style="margin-bottom:14px;font-weight:500">${outlook(p)}</p><dl class="kv">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl><div>${actions(p)}</div><p class="note">${link(txUrl(p.tx), "See the trade on-chain")}${expired(p) ? "" : ` · <a href="${reminder(p)}" download="ombrelle-${p.asset}-${day(p.expiry, { day: "numeric", month: "short" }).replace(" ", "-")}.ics">Add the expiry to a calendar</a>`}</p>${view.who === "demo" ? `<p class="note">A position of the demo account, not yours.</p>` : ""}`,
  );
}

function actions(p: Position): string {
  if (view.who !== "mine" || !p.tradable || expired(p)) return "";
  const verb = p.strategy === "earn" ? "Buy it back" : "Sell it back";
  const error = "error" in exit && exit.error ? `<p class="err" role="alert">${esc(exit.error)}</p>` : "";
  if (exit.name === "none")
    return `${error}<button class="btn ghost" data-do="ask" style="width:100%">${verb} before expiry</button>`;
  if (exit.name === "offer") {
    const after = {
      protect: "Your cover ends",
      earn: `Your ${p.asset} is unlocked`,
      bet: "The position ends",
      fall: "The position ends",
    }[p.strategy];
    return `${error}<p style="margin-bottom:12px"><strong style="font-weight:600">${esc(exit.maker)}</strong> ${p.strategy === "earn" ? "asks" : "offers"} ${usd(exit.premium)} USDC, the best quote. ${after} right away.</p><button class="btn" data-do="close" style="width:100%">${verb} for ${usd(exit.premium)} USDC</button><button class="btn ghost" data-do="keep" style="width:100%;margin-top:8px;box-shadow:none">Keep it</button>`;
  }
  return `<div class="clock" style="margin:0"><span class="spin">${parasol(36)}</span><strong style="font-weight:600">${exit.name === "asking" ? "Asking every maker" : esc(exit.text)}</strong></div>`;
}

// ------------------------------------------------------------------ closing early
const selected = () => rows().find((p) => p.id === view.id);
const redraw = () => drawCard(selected());

async function askExit(p: Position) {
  const asked: Exit = { name: "asking" };
  exit = asked;
  redraw();
  tell("Asking every maker");
  try {
    const request: Ask = {
      instrument: { type: INSTRUMENT[p.strategy], legs: contractLegs(p.strategy, p.legs) },
      side: p.strategy === "earn" ? "buy_back" : "sell_long",
      size: p.size.toFixed(7),
    };
    const w = readOffers(await post("/api/rfq", { ...request, taker: session.wallet!.address }), request)[0];
    if (exit !== asked) return; // another position was picked meanwhile: this price isn't for it
    exit = w
      ? {
          name: "offer",
          premium: w.premium,
          maker: w.maker,
          until: w.until,
          quote: w.quote,
          signature: w.signature,
        }
      : { name: "none", error: "No maker is buying it right now. It still settles by itself at expiry." };
  } catch (e) {
    if (exit !== asked) return;
    exit = { name: "none", error: readable(e) };
  }
  redraw();
  if (exit.name === "offer") tell(`Best price: ${usd(exit.premium)} USDC, from ${exit.maker}.`);
}

async function closeNow(p: Position) {
  if (exit.name !== "offer") return;
  if (exit.until < Date.now() / 1000 + 3) return askExit(p); // too old to land: ask for a fresh price first
  const offer = exit;
  const progress = (text: string) => ((exit = { name: "signing", text }), redraw(), tell(text));
  try {
    progress("Preparing");
    const prepared = await post("/api/fill/prepare", {
      taker: session.wallet!.address,
      quote: offer.quote,
      signature: offer.signature,
    });
    await session.wallet!.send(prepared, progress);
    progress("Closing the position");
    await refreshUntil(() => !session.positions.some((x) => x.id === p.id && x.open));
    exit = { name: "none" };
    fresh = null;
    drawPositions();
  } catch (e) {
    exit = { name: "none", error: readable(e) };
    redraw();
  }
}

// ------------------------------------------------------------------ page
export function mountPositions() {
  onSession(() => {
    if (session.wallet) return;
    fresh = null; // disconnected: nothing of that account stays on screen
    exit = { name: "none" };
  });
  $("#past").onclick = (e) => {
    if ((e.target as Element).id !== "allPast") return;
    showAll = true;
    drawPositions();
  };
  $("#held").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b || exit.name === "signing") return;
    view.id = b.dataset.id!;
    exit = { name: "none" };
    drawPositions();
  };
  $("#card").onclick = (e) => {
    const action = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    const p = selected();
    if (action === "trade") go("trade");
    if (action === "connect") void openWallet();
    if (action === "keep") ((exit = { name: "none" }), redraw());
    if (p && action === "ask") void askExit(p);
    if (p && action === "close") void closeNow(p);
  };
}

export function drawPositions() {
  // real positions of the demo account until the visitor has a wallet
  view.who = view.chosen ?? (session.wallet ? "mine" : "demo");
  segmented(
    $("#pW"),
    [
      ["mine", "Mine"],
      ["demo", "Demo account"],
    ],
    view.who,
    (v) => {
      if (exit.name === "signing") return drawPositions();
      Object.assign(view, { chosen: v, id: "" });
      fresh = null;
      exit = { name: "none" };
      drawPositions();
    },
  );
  if (exit.name === "signing") return; // the position being closed stays on screen
  const all = rows();
  const open = all.filter((p) => p.open);
  const closed = all.filter((p) => !p.open);
  const p = open.find((x) => x.id === view.id) ?? open[0];
  view.id = p?.id ?? "";

  const celebrate = p && isFresh(p);
  $("#pT").textContent = celebrate ? NEW_TITLE[p.strategy] : view.who === "mine" ? "Your positions" : "Demo positions";
  $("#pL").textContent = celebrate
    ? newLead(p)
    : view.who === "demo"
      ? "Real testnet trades, on the account that follows the rules on the Protect page."
      : open.length
        ? "Prices move with the makers. Everything settles at 08:00 UTC on its expiry date."
        : "Options you buy or sell appear here.";

  // money in a maker is not in the balance: say where it is
  const maker = view.who === "mine" && isMaker(session.maker) ? session.maker : null;
  const its = { paused: "is paused", starting: "is opening" }[maker?.state as string] ?? "is open";
  paint(
    $("#pM"),
    maker ? `Your maker ${its} and holds ${usd(inMaker(maker))} USDC of yours, bond included. <a href="#maker">See it</a>` : "",
  );
  $("#pM").hidden = !maker;

  $("#held").parentElement!.style.display = open.length ? "" : "none";
  paint($("#held"), open.map(row).join(""));
  drawCard(p);
  paint($("#past"), closed.length ? history(closed) : "");
  $("#past").parentElement!.hidden = !closed.length;
}

function row(p: Position): string {
  const close = expired(p) ? null : closeValue(p, live.series);
  const earn = p.strategy === "earn";
  const value = close ? `${earn ? signed(result(p, close)) : usd(close.value)} USDC` : "";
  return `<li><button type="button" data-id="${p.id}" aria-pressed="${p.id === view.id}"><span><b>${title(p)}</b><small>${kind(p)}</small></span><span>${value}<small>${close ? (earn ? "result so far" : "worth now") : ""}</small></span><span>${day(p.expiry)}<small>${timeLeft(p.expiry)}</small></span></button></li>`;
}

/** The past positions shown before "Show all". */
const FIRST = 6;
let showAll = false;

function history(closed: Position[]): string {
  const line = (p: Position) => {
    // a covered call is paid first; buying it back, or ending above the strike, is what it costs
    const earn = p.strategy === "earn";
    const paid = earn ? Math.max(0, -p.payout) : p.premium;
    const got = earn ? p.premium : p.payout;
    return `<tr><td><strong style="font-weight:600">${title(p)}</strong></td><td data-l="Paid, USDC">${usd(paid)}</td><td data-l="Received, USDC">${usd(got)}</td><td data-l="Expiry">${p.closedEarly ? "closed early" : day(p.expiry)}</td><td data-l="Result, USDC">${signed(got - paid)}</td><td data-l="Proof">${link(txUrl(p.tx), p.tx.slice(0, 6))}</td></tr>`;
  };
  return `<div class="head"><h2>Past positions</h2><p>Settled by the contract after each fixing, or sold back before expiry.</p></div><div class="lay pack"><table class="stk"><thead><tr><th>Position</th><th>Paid, USDC</th><th>Received, USDC</th><th>Expiry</th><th>Result, USDC</th><th>Proof</th></tr></thead><tbody>${(showAll ? closed : closed.slice(0, FIRST)).map(line).join("")}</tbody></table>${showAll || closed.length <= FIRST ? "" : `<button class="btn ghost" id="allPast" style="margin-top:18px">Show all ${closed.length}</button>`}</div>`;
}

/** Countdowns, without redrawing anything else. */
export function tickPositions() {
  for (const b of $$("#held button")) {
    const p = rows().find((x) => x.id === b.dataset.id);
    if (p) b.lastElementChild!.lastElementChild!.textContent = timeLeft(p.expiry);
  }
}
