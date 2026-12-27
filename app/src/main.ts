import "./style.css";
import "./beach.js";
import { drawHome, mountHome } from "./pages/home.ts";
import { drawLedger, mountLedger } from "./pages/ledger.ts";
import { drawLoan, mountLoan } from "./pages/loan.ts";
import { drawLoans, mountLoans } from "./pages/loans.ts";
import { drawMaker, mountMaker } from "./pages/maker.ts";
import { drawPlay, mountPlay } from "./pages/play.ts";
import { drawPositions, mountPositions, tickPositions } from "./pages/positions.ts";
import { mountProof } from "./pages/proof.ts";
import { drawProtect, mountProtect } from "./pages/protect.ts";
import { drawTrade, mountTrade } from "./pages/trade.ts";
import { mountWallet } from "./pages/wallet.ts";
import { page, startRouter, type Page } from "./router.ts";
import { live, onUpdate, start } from "./store.ts";
import { $, $$, parasol } from "./ui.ts";
import { onSession, refresh, restoreSession } from "./wallet/session.ts";

const DRAW: Record<Page, (fresh: boolean) => void> = {
  home: drawHome,
  play: drawPlay,
  trade: drawTrade,
  protect: drawProtect,
  loans: () => (drawLoans(), drawLoan()),
  maker: drawMaker,
  positions: drawPositions,
  ledger: drawLedger,
};
/** `fresh`: the page was just opened, or its width changed. */
const draw = (p: Page, fresh: boolean) => live.loaded && DRAW[p](fresh);

for (const el of $$<HTMLElement>("[data-para]")) el.innerHTML = parasol(Number(el.dataset.para));
mountHome();
mountPlay();
mountTrade();
mountProtect();
mountLoans();
mountLoan();
mountMaker();
mountPositions();
mountLedger();
mountProof();
mountWallet();

startRouter((p) => draw(p, true));
onUpdate(() => {
  draw(page(), false);
  const minutes = Math.floor((Date.now() - live.updatedAt) / 60_000);
  offline(minutes >= 2 ? `The testnet gateway isn't answering: these prices are ${minutes} minutes old. Trying again.` : "");
});
onSession(() => draw(page(), false));
// on a phone, the sections after the first are folded: what depends on their width is drawn when they open
addEventListener("click", (e) => {
  const b = (e.target as Element).closest<HTMLElement>(".fold");
  if (!b) return;
  const open = b.getAttribute("aria-expanded") !== "true";
  b.setAttribute("aria-expanded", String(open));
  if (open) draw(page(), true);
});
let width = innerWidth;
addEventListener("resize", () => {
  if (width === innerWidth) return; // a phone's address bar moving
  width = innerWidth;
  draw(page(), true);
});
setInterval(() => page() === "positions" && tickPositions(), 30_000);
setInterval(() => !document.hidden && void refresh(), 60_000);

function offline(text: string) {
  const banner = $("#offline");
  if (banner.textContent !== text) banner.textContent = text;
  banner.hidden = !text;
}
/** The gateway may be out of reach: say so and keep trying. */
async function boot() {
  for (;;) {
    try {
      await start();
      break;
    } catch (e) {
      offline(`${(e as Error).message} Trying again.`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  offline("");
  document.body.classList.add("loaded");
  draw(page(), true);
  await restoreSession();
}
/** A new version went online while this page was open, and its older files are gone: take the new one, once a minute at most. */
addEventListener("vite:preloadError", () => {
  try {
    if (Date.now() - Number(sessionStorage.getItem("ombrelle.reload")) < 60_000) return;
    sessionStorage.setItem("ombrelle.reload", String(Date.now()));
  } catch {
    return; // nothing would stop a loop
  }
  location.reload();
});
/** The parts a click needs are fetched while nothing happens: a click is faster, and an update no longer breaks an open page. */
const ahead = () => {
  if ((navigator as any).connection?.saveData) return;
  for (const part of [
    () => import("./wallet/instant.ts"),
    () => import("./wallet/passkey.ts"),
    () => import("./cheat.ts"),
    () => import("./proof.ts"),
    () => import("./blend.ts"),
  ])
    void part().catch(() => {});
};

void boot().then(() => setTimeout(ahead, 2500));
