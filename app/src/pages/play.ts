/** Play: the whole product, one button at a time (steps in ../play.ts). */
import { REPO, txUrl } from "../config.ts";
import { esc, usd } from "../format.ts";
import type { Offer } from "../options.ts";
import { newGame, playing, resume, STEPS, type Outcome } from "../play.ts";
import { $, link, paint, parasol, still, tell } from "../ui.ts";
import { button, facts } from "./protect.ts";
import { readable } from "./trade.ts";

const KEY = "ombrelle.play";
/** `at`: the step on screen; STEPS.length once it is over */
let game: { at: number; seen: Record<string, Outcome>; account?: string } = { at: 0, seen: {} };
let busy: { text: string; offers?: Offer[] } | null = null;
let error = "";
/** the page goes on by itself */
let auto = false;
let next = 0;

try {
  const kept = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
  if (kept?.seen && kept.at <= STEPS.length) {
    game = kept;
    resume(game.account);
  }
} catch {
  /* a new game */
}
const keep = () => {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(game));
  } catch {
    /* private mode */
  }
};

const lanes = (offers: { maker: string; premium: number }[]) =>
  `<div class="race">${offers
    .slice(0, 3)
    .map(
      (o, i) =>
        `<div class="lane ${i ? "lost" : "win"}"><span class="who">${esc(o.maker)}${i ? "" : '<span class="sm">, best price</span>'}</span><strong>${usd(o.premium)}</strong></div>`,
    )
    .join("")}</div>`;
const proofs = (list: [string, string][] = []) =>
  list.length ? `<p class="note">On Stellar: ${list.map(([name, tx]) => link(txUrl(tx), name)).join(", ")}</p>` : "";

function drawCard() {
  const el = $("#plCard");
  const step = STEPS[game.at];
  if (!step) {
    const trades = STEPS.flatMap((s) => game.seen[s.id]?.proofs ?? []).length;
    return paint(
      el,
      `<div class="done"><div style="display:grid;place-items:center">${parasol(104)}</div><h3 style="margin-top:18px;font-size:24px">That was Ombrelle</h3><p class="mute" style="margin-bottom:16px">${trades ? `${trades} transactions to open on Stellar, in the list. ` : ""}With a passkey, you can also:</p></div><ul class="evs"><li><b>Cover a loan of your own</b><a class="tx" href="#loans">Loans</a></li><li><b>Open your own market maker</b><a class="tx" href="#maker">Maker</a></li><li><b>Sign the agent's limits</b><a class="tx" href="#protect">Protect</a></li><li><b>Add a quantum-safe key</b><a class="tx" href="${REPO}/blob/main/docs/quantum.md" target="_blank" rel="noopener">How</a></li></ul>${button("again", "Play again", true)}`,
    );
  }
  if (busy)
    return paint(
      el,
      `<h3 aria-level="2">${step.title}</h3>${busy.offers ? lanes(busy.offers) : ""}<div class="done" style="padding:${busy.offers ? "10px 0 14px" : "30px 0 34px"}"><div class="spin">${parasol(busy.offers ? 56 : 88)}</div><p style="margin-top:16px;font-weight:600">${esc(busy.text)}</p></div>`,
    );
  const seen = game.seen[step.id];
  if (seen) {
    const last = game.at === STEPS.length - 1;
    const [page, name] = step.more;
    return paint(
      el,
      `<div class="big ${seen.refused ? "no" : "yes"}">${esc(seen.big)}</div><p style="margin-bottom:16px">${esc(seen.lead)}</p>${seen.offers ? lanes(seen.offers) : ""}${seen.facts ? facts(seen.facts.map(([k, v]) => [k, esc(v)])) : ""}${button("next", last ? "Finish" : `Next: ${STEPS[game.at + 1].name.replace(/^./, (c) => c.toLowerCase())}`)}${proofs(seen.proofs)}<p class="note">${auto ? `<button class="lnk" data-do="stop">Stop here</button>` : `More on <a href="#${page}">${name}</a>`}</p>`,
    );
  }
  paint(
    el,
    `<h3 aria-level="2">${step.title}</h3><p style="margin-bottom:18px">${step.text}</p>${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}${button("run", error ? "Try again" : step.button)}${game.at === 0 ? `<div style="height:8px"></div>${button("auto", "Play it all for me", true)}` : ""}<p class="note">${game.at === 0 ? "A test account with free test money opens in this browser. Nothing to install or sign, and your own account isn't used." : `<button class="lnk" data-do="skip">Skip this step</button>`}</p>`,
  );
}

export function drawPlay() {
  paint(
    $("#plList"),
    STEPS.map((s, i) => {
      const seen = game.seen[s.id];
      return `<li class="${seen ? "ok" : ""}"><button type="button" data-i="${i}" ${i === game.at ? 'aria-current="step"' : ""} ${busy ? "disabled" : ""}><i>${seen ? "✓" : i + 1}</i><span><b>${s.name}</b><small>${esc(seen ? seen.big : s.does)}</small></span></button></li>`;
    }).join(""),
  );
  drawCard();
}

function goTo(i: number) {
  clearTimeout(next);
  game.at = i;
  error = "";
  keep();
  drawPlay();
}
function advance() {
  goTo(game.at + 1);
  if (auto && STEPS[game.at] && !game.seen[STEPS[game.at].id]) void run();
  else if (!STEPS[game.at]) auto = false;
}

async function run() {
  const step = STEPS[game.at];
  if (!step || busy) return;
  error = "";
  busy = { text: "Starting" };
  drawPlay();
  const say = (text: string) => {
    if (!busy) return;
    busy.text = text;
    drawCard();
    tell(text);
  };
  try {
    const seen = await step.run({
      say,
      race: (offers) => {
        busy!.offers = offers;
      },
      tx: (id) => game.seen[id]?.proofs?.[0][1],
    });
    game.seen[step.id] = seen;
    game.account = playing();
    keep();
    tell(`${seen.big}. ${seen.lead}`);
    if (!seen.refused) dispatchEvent(new CustomEvent("ombrelle:open", { detail: 60 }));
    if (auto) next = window.setTimeout(advance, 4500);
  } catch (e) {
    console.warn(e);
    error = readable(e);
    auto = false;
  }
  busy = null;
  drawPlay();
}

export function mountPlay() {
  $("#plList").onclick = (e) => {
    const b = (e.target as Element).closest<HTMLElement>("[data-i]");
    if (!b || busy) return;
    auto = false;
    goTo(Number(b.dataset.i));
    if (innerWidth <= 860) $("#plCard").scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  };
  $("#plCard").onclick = (e) => {
    const action = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (action === "run") void run();
    if (action === "auto") ((auto = true), void run());
    if (action === "stop") ((auto = false), clearTimeout(next), drawPlay());
    if (action === "next") advance();
    if (action === "skip") ((auto = false), advance());
    if (action === "again") ((game = { at: 0, seen: {} }), newGame(), goTo(0));
  };
}
