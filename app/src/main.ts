import "./style.css";
import "./beach.js";
import { drawHome, mountHome } from "./pages/home.ts";
import { drawLedger, mountLedger } from "./pages/ledger.ts";
import { drawPositions, mountPositions, tickPositions } from "./pages/positions.ts";
import { drawProtect, mountProtect } from "./pages/protect.ts";
import { drawTrade, mountTrade } from "./pages/trade.ts";
import { mountWallet } from "./pages/wallet.ts";
import { page, startRouter, type Page } from "./router.ts";
import { live, onUpdate, start } from "./store.ts";
import { $, $$, parasol } from "./ui.ts";
import { onSession, refresh, restoreSession } from "./wallet/session.ts";

const DRAW: Record<Page, (fresh: boolean) => void> = {
  home: drawHome,
  trade: drawTrade,
  protect: drawProtect,
  positions: drawPositions,
  ledger: drawLedger,
};
/** `fresh`: the page was just opened, or its width changed. */
const draw = (p: Page, fresh: boolean) => live.loaded && DRAW[p](fresh);

for (const el of $$<HTMLElement>("[data-para]")) el.innerHTML = parasol(Number(el.dataset.para));
mountHome();
mountTrade();
mountProtect();
mountPositions();
mountLedger();
mountWallet();

startRouter((p) => draw(p, true));
onUpdate(() => draw(page(), false));
onSession(() => draw(page(), false));
let width = innerWidth;
addEventListener("resize", () => {
  if (width === innerWidth) return; // a phone's address bar moving
  width = innerWidth;
  draw(page(), true);
});
setInterval(() => page() === "positions" && tickPositions(), 30_000);
setInterval(() => !document.hidden && void refresh(), 60_000);

/** The gateway may be out of reach: say so and keep trying. */
async function boot() {
  const banner = $("#offline");
  for (;;) {
    try {
      await start();
      break;
    } catch (e) {
      banner.textContent = `${(e as Error).message} Trying again.`;
      banner.hidden = false;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  banner.hidden = true;
  document.body.classList.add("loaded");
  draw(page(), true);
  await restoreSession();
}
void boot();
