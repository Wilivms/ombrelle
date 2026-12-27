import { drawCheat, mountCheat } from "./cheat.ts";
import { CONTRACTS, contractUrl, txUrl } from "../config.ts";
import { day, esc, price, short, shortDay, strike, usd, type Asset } from "../format.ts";
import { bestPrice, defaultStrike, expiries, hasRoom, MAKERS, strikesFor, type Series, spread } from "../options.ts";
import { live } from "../store.ts";
import { $, $$, link, paint, roll, segmented, still } from "../ui.ts";
import { openTicket } from "./trade.ts";

const now = () => Date.now() / 1000;
const QUICK_SIZE = 1000;

// ------------------------------------------------------------------ quick quote on the hero
const quick = { expiry: 0, strike: 0 };
/** Five floors from the listed puts, up to just above the price. */
const floors = (): Series[] =>
  strikesFor(live.series, "XLM", "protect", quick.expiry)
    .filter((s) => s.strike <= live.spot.XLM * 1.04 && bestPrice([], s, "protect"))
    .slice(-5);

/** Bars that jump under the slider's path, then settle. */
const wake = new Float32Array(48);
let waking = 0;

function drawLadder() {
  const list = floors();
  if (!list.length) return;
  const svg = $<SVGSVGElement>("#lad");
  const w = svg.clientWidth || 420;
  const gap = list.length > 1 ? list[1].strike - list[0].strike : 0.005;
  const lo = list[0].strike - gap / 2;
  const hi = Math.max(list.at(-1)!.strike + gap / 2, live.spot.XLM * 1.005);
  const x = (v: number) => ((v - lo) / (hi - lo)) * w;
  const step = w / wake.length;
  let out = "";
  for (let i = 0; i < wake.length; i++) {
    const h = 20 + wake[i] * 20;
    const at = lo + ((hi - lo) * (i + 0.5)) / wake.length;
    out += `<rect x="${(step * (i + 0.2)).toFixed(1)}" y="${(40 - h).toFixed(1)}" width="${(step * 0.6).toFixed(1)}" height="${h.toFixed(1)}" rx="${(step * 0.3).toFixed(1)}" fill="${at <= quick.strike ? "#1648c8" : "#d5dfe6"}"/>`;
  }
  out += `<rect x="${x(quick.strike) - 2}" y="6" width="4" height="40" rx="2" fill="#0b2239"/>`;
  out += `<line x1="${x(live.spot.XLM)}" x2="${x(live.spot.XLM)}" y1="14" y2="46" stroke="#0b2239" stroke-width="1.5" stroke-dasharray="3 3"/>`;
  for (const s of list) {
    const on = s.strike === quick.strike;
    out += `<text x="${x(s.strike)}" y="62" text-anchor="middle" font-size="13.5" fill="${on ? "#0b2239" : "#4d6274"}" font-weight="${on ? 600 : 400}">${strike("XLM", s.strike)}</text>`;
  }
  svg.innerHTML = out;
}

function splash(from: number, to: number) {
  const list = floors();
  const lo = list[0].strike;
  const span = list.at(-1)!.strike - lo || 1;
  const bar = (v: number) => ((v - lo) / span) * (wake.length * 0.8) + wake.length * 0.1;
  const [a, z] = [bar(Math.min(from, to)), bar(Math.max(from, to))];
  for (let i = Math.floor(a); i <= z; i++)
    wake[i] = Math.max(wake[i], 0.35 + 0.65 * (from < to ? (i - a) / (z - a) : (z - i) / (z - a)));
  const settle = () => {
    let moving = false;
    for (let i = 0; i < wake.length; i++) {
      wake[i] *= 0.9;
      if (wake[i] > 0.02) moving = true;
      else wake[i] = 0;
    }
    drawLadder();
    waking = moving ? requestAnimationFrame(settle) : 0;
  };
  if (!waking) waking = requestAnimationFrame(settle);
}

function drawQuick(from?: number) {
  const dates = spread(expiries(live.series, "XLM", now()), 5);
  if (!dates.includes(quick.expiry)) quick.expiry = dates[Math.min(1, dates.length - 1)];
  const list = floors();
  if (!list.length) return;
  if (!list.some((s) => s.strike === quick.strike)) quick.strike = defaultStrike(list, "protect", live.spot.XLM)!;
  const s = list.find((x) => x.strike === quick.strike)!;
  const best = bestPrice([], s, "protect", QUICK_SIZE)!;
  const slider = $<HTMLInputElement>("#strike");
  slider.max = String(list.length - 1);
  slider.value = String(list.indexOf(s));
  slider.setAttribute("aria-valuetext", `${strike("XLM", s.strike)} USDC`);
  if (from && from !== quick.strike && !still) splash(from, quick.strike);
  else drawLadder();
  roll($("#qk"), strike("XLM", s.strike));
  roll($("#qp"), usd(best.price * QUICK_SIZE));
  $("#qs").textContent = live.spot.XLM.toFixed(4);
  $("#qm").textContent = "the best price wins";
  paint(
    $("#qk3"),
    s.quotes
      .map((q, i) => ({ q, i }))
      .filter(({ q, i }) => q.ask && (i === best.index || hasRoom([], s, "protect", i, QUICK_SIZE)))
      .sort((a, b) => a.q.ask - b.q.ask)
      .map(
        ({ q, i }) =>
          `<li${i === best.index ? ' class="on"' : ""}><small>${MAKERS[i].name}</small>${usd(q.ask * QUICK_SIZE)}</li>`,
      )
      .join(""),
  );
  $("#shade").innerHTML = `${strike("XLM", s.strike)} floor<small>until ${day(quick.expiry)}</small>`;
  paint(
    $("#qx"),
    dates.map((x) => `<button type="button" data-x="${x}" aria-pressed="${x === quick.expiry}">${shortDay(x)}</button>`).join(""),
  );
}

// ------------------------------------------------------------------ strip
const nextFixing = () => {
  const d = new Date();
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8);
  return t > d.getTime() ? t : t + 864e5;
};
export const cells = (rows: [string, string, string?][]) =>
  rows.map(([k, v, id]) => `<div><dt>${k}</dt><dd${id ? ` id="${id}"` : ""}>${v}</dd></div>`).join("");
function drawStrip() {
  paint(
    $("#strip"),
    cells([
      ["XLM price", live.spot.XLM.toFixed(4)],
      ["Next fixing in", "", "cd"],
      ["Makers online", live.makersOnline.replace("/", " of ")],
    ]),
  );
  tick();
}
function tick() {
  const el = document.getElementById("cd");
  if (!el) return;
  const s = Math.max(0, Math.floor((nextFixing() - Date.now()) / 1000));
  el.textContent = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

// ------------------------------------------------------------------ fixings
const SOURCE: Record<string, string> = {
  reflector_cex: "Reflector",
  chainlink: "Chainlink",
  redstone: "RedStone",
  pyth_pro: "Pyth Pro",
};
const RULE: Record<string, string> = {
  median: "Median of the sources",
  pyth_preferred: "Pyth Pro, confirmed by another source",
  outlier_dropped: "Median, one outlier dropped",
  extended_window: "Median over a longer window",
  degraded: "Fallback source",
};
let fixing = "";
const fixings = () => live.fixings.slice(0, 9);
const keyOf = (f: { asset: Asset; expiry: number }) => `${f.asset}:${f.expiry}`;

function drawFixings() {
  const list = fixings();
  if (!list.length) return;
  if (!list.some((f) => keyOf(f) === fixing)) fixing = keyOf(list.find((f) => f.asset === "XLM") ?? list[0]);
  paint(
    $("#fixl"),
    list
      .map(
        (f) =>
          `<li><button type="button" data-k="${keyOf(f)}" aria-pressed="${keyOf(f) === fixing}"><span>${f.asset}</span><span>${day(f.expiry)}</span><span>${price(f.asset, f.price)}</span></button></li>`,
      )
      .join(""),
  );
}

/** Push feeds publish when the price has moved enough, so the last value can be older than the expiry. */
const published = (age: number) => {
  const mins = Math.round(age / 60);
  return mins < 1 ? "" : mins < 60 ? `${mins} min before` : `${Math.floor(mins / 60)} h ${mins % 60} before`;
};
/** Each oracle floats at its distance from the price that was used. */
function drawFixing(animate = true) {
  const f = fixings().find((x) => keyOf(x) === fixing);
  if (!f) return;
  const plot = $("#plot");
  const mins = Math.max(1, Math.round((f.settledAt - f.expiry) / 60));
  const after = mins < 180 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} days`;
  plot.innerHTML = `<div class="row" style="align-items:end"><div><span>${f.asset} on ${day(f.expiry)}</span><div class="num" id="fxn"></div></div><span>${f.late ? "Late settlement, on Chainlink's history" : (RULE[f.rule] ?? esc(f.rule))}</span></div><svg></svg><div class="row sm"><span>Settled ${after} after expiry, ${f.rejected ? `${f.rejected} source${f.rejected > 1 ? "s" : ""} rejected` : "no source rejected"}</span><a href="${txUrl(f.tx)}" target="_blank" rel="noopener">See the transaction</a></div>`;
  roll($("#fxn"), price(f.asset, f.price));

  const svg = $<SVGSVGElement>("svg", plot);
  const w = svg.clientWidth || 600;
  const sources = f.sources
    .map((s) => ({ name: SOURCE[s.source] ?? s.source, off: (s.price / f.price - 1) * 100, age: s.age }))
    .sort((a, b) => a.off - b.off);
  const max = Math.max(0.3, ...sources.map((s) => Math.abs(s.off))) * 1.15;
  const x = (off: number) => w * 0.5 + (off / max) * Math.min(w * 0.4, w * 0.5 - 92);
  const gap = 200 / sources.length;
  const rows = sources.map((s, i) => {
    const y = gap * (i + 0.5);
    const used = Math.abs(s.off) < 1e-6;
    const left = s.off <= 0;
    const tx = x(s.off) + (left ? -24 : 40);
    const anchor = left ? "end" : "start";
    const note = used
      ? f.rule === "median"
        ? "the median"
        : "the price used"
      : `${s.off > 0 ? "+" : "−"}${Math.abs(s.off).toFixed(2)} %`;
    const age = published(s.age);
    return `<line x1="${x(0)}" x2="${x(s.off)}" y1="${y}" y2="${y}" stroke="#fff" stroke-width="2"/><image class="fl" href="/img/${used ? "b_yel" : "b_red"}.webp" x="${x(s.off) - 27}" y="${y - 27}" width="54" height="54" data-x="${x(s.off)}"/><text x="${tx}" y="${y - (age ? 9 : 1)}" text-anchor="${anchor}" fill="#fff" font-size="16" font-weight="600">${esc(s.name)}</text><text x="${tx}" y="${y + (age ? 7 : 17)}" text-anchor="${anchor}" fill="#fff" font-size="14">${note}</text><text x="${tx}" y="${y + 22}" text-anchor="${anchor}" fill="#fff" font-size="13">${age}</text>`;
  });
  svg.innerHTML = `<line x1="${x(0)}" x2="${x(0)}" y1="0" y2="206" stroke="#ffd900" stroke-width="2.5"/>${rows.join("")}`;
  if (still || !animate) return;
  $$<HTMLElement>(".fl", svg).forEach((c, i) =>
    c.animate([{ transform: `translateX(${x(0) - Number(c.dataset.x)}px)` }, { transform: "none" }], {
      duration: 620,
      delay: i * 60,
      easing: "cubic-bezier(.2,1.3,.4,1)",
      fill: "backwards",
    }),
  );
}

// ------------------------------------------------------------------ makers' spreads, as beach towels
const towel = { expiry: 0, strike: 0 };
function drawTowels() {
  const dates = spread(expiries(live.series, "XLM", now()), 5);
  if (!dates.includes(towel.expiry)) towel.expiry = dates[Math.min(1, dates.length - 1)];
  const quoted = strikesFor(live.series, "XLM", "protect", towel.expiry).filter((s) => s.quotes.some((q) => q.bid && q.ask));
  const near = [...quoted]
    .sort((a, b) => Math.abs(a.strike - live.spot.XLM) - Math.abs(b.strike - live.spot.XLM))
    .slice(0, 5)
    .sort((a, b) => a.strike - b.strike);
  if (!near.length) return;
  if (!near.some((s) => s.strike === towel.strike))
    towel.strike = [...near].sort((a, b) => Math.abs(a.strike - live.spot.XLM) - Math.abs(b.strike - live.spot.XLM))[0].strike;
  segmented(
    $("#sk"),
    near.map((s) => [s.strike, strike("XLM", s.strike)]),
    towel.strike,
    (v) => ((towel.strike = v), sizeTowels()),
  );
  segmented(
    $("#sx"),
    dates.map((x) => [x, shortDay(x)]),
    towel.expiry,
    (v) => ((towel.expiry = v), drawTowels()),
  );
  sizeTowels();
}
function sizeTowels() {
  const s = strikesFor(live.series, "XLM", "protect", towel.expiry).find((x) => x.strike === towel.strike);
  const box = $("#tows");
  if (!s) return;
  if (!box.firstChild)
    box.innerHTML = MAKERS.map((m) => {
      const cloth = `<i style="background-image:url(/img/t_${m.towel}.webp)"></i>`;
      return `<div class="tw"><div><h3>${m.name}</h3><dl><div><dt>buys at</dt><dd></dd></div><div><dt>sells at</dt><dd></dd></div></dl></div><div><div class="cloth" style="width:120px">${cloth}${cloth}<b></b></div></div></div>`;
    }).join("");
  const wide = innerWidth > 760;
  const full = Math.min(wide ? 690 : 500, box.clientWidth - (wide ? 260 : 46));
  const spreads = s.quotes.map((q) => (q.bid && q.ask ? ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 100 : null));
  const max = Math.max(...spreads.map((g) => g ?? 0)) || 1;
  $$(".tw", box).forEach((row, i) => {
    const [bid, ask] = $$("dd", row);
    const gap = spreads[i];
    roll(bid, s.quotes[i].bid ? s.quotes[i].bid.toFixed(5) : "no bid");
    roll(ask, s.quotes[i].ask ? s.quotes[i].ask.toFixed(5) : "no offer");
    const cloth = $(".cloth", row);
    cloth.style.visibility = gap === null ? "hidden" : "";
    if (gap === null) return;
    cloth.style.width = `${Math.max(92, (gap / max) * full)}px`;
    $(":scope>b", cloth).textContent = `${gap < 10 ? gap.toFixed(1) : Math.round(gap)} %`;
  });
}

// ------------------------------------------------------------------ page
const ON_CHAIN: [string, string, string][] = [
  ["Market", "Checks each maker signature, moves premium and collateral in one transaction, pays claims.", CONTRACTS.market],
  [
    "Oracle guard",
    "Reads the oracles at expiry, drops any source more than 1.5 % away, stores the fixing for good.",
    CONTRACTS.oracleGuard,
  ],
  ["Agent limits", "Caps what the agent may trade: which options, how much per fill, how much in total.", CONTRACTS.marketLimits],
  ["Transfer limits", "Lets the agent send funds to the market contract and nowhere else.", CONTRACTS.transferTo],
  ["Loan guard", "Lets the agent repay your loan with what the put earned, and refuses every other call.", CONTRACTS.loanGuard],
  ["Quantum-safe key", "Checks the second signature of the accounts that ask for one.", CONTRACTS.mldsaVerifier],
];

export function mountHome() {
  mountCheat();
  $("#ct").innerHTML = ON_CHAIN.map(
    ([name, text, id]) => `<li><h3>${name}</h3><p class="mute">${text}</p>${link(contractUrl(id), short(id))}</li>`,
  ).join("");
  $("#strike").oninput = (e) => {
    const from = quick.strike;
    const picked = floors()[Number((e.target as HTMLInputElement).value)];
    if (!picked) return; // prices are still loading
    quick.strike = picked.strike;
    drawQuick(from);
  };
  $("#qx").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    quick.expiry = Number(b.dataset.x);
    drawQuick();
    $(`#qx [data-x="${quick.expiry}"]`).focus();
  };
  $("#qgo").onclick = () =>
    openTicket({ asset: "XLM", strategy: "protect", expiry: quick.expiry, strike: quick.strike, size: QUICK_SIZE });
  $("#fixl").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    fixing = b.dataset.k!;
    drawFixings();
    drawFixing();
    $(`#fixl [data-k="${fixing}"]`).focus();
  };
  $("[data-way=earn]").onclick = () => openTicket({ asset: "XLM", strategy: "earn", strike: 0 });
  $("[data-way=up]").onclick = () => openTicket({ asset: "XLM", strategy: "bet", strike: 0 });
  setInterval(tick, 1000);
}

/** `fresh`: the page was just opened or resized, so what depends on its width is redrawn too. */
export function drawHome(fresh: boolean) {
  drawQuick();
  drawStrip();
  drawFixings();
  if (fresh || !$("#plot").firstChild) drawFixing(fresh);
  drawCheat();
  drawTowels();
}
