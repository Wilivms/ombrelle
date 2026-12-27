import { $, $$, still } from "./ui.ts";

export const PAGES = ["home", "play", "trade", "protect", "loans", "maker", "positions", "ledger"] as const;
export type Page = (typeof PAGES)[number];
const isPage = (s: string): s is Page => (PAGES as readonly string[]).includes(s);

export const page = () => document.body.dataset.p as Page;
let draw: (p: Page) => void = () => {};
let openAfter: number | undefined;
let started = false;

/** Open a page. `openParasolAfter` (ms): the parasol opens again once the beach has travelled there. */
export function go(p: Page, o: { openParasolAfter?: number } = {}) {
  openAfter = o.openParasolAfter;
  location.hash = p;
}

/** The header turns white once the sea is out of sight. */
const markScroll = () => document.body.classList.toggle("past", scrollY > (page() === "home" ? innerHeight * 0.72 : 40));

/** The content steps aside while the beach travels underneath (beach.js listens to `ombrelle:page`). */
function route() {
  const hash = location.hash.slice(1).split("/")[0]; // what follows belongs to the page (trade.ts)
  const to: Page = isPage(hash) ? hash : "home";
  const from = page();
  const moved = started && from !== to;
  const dir = Math.sign(PAGES.indexOf(to) - PAGES.indexOf(from));
  started = true;

  const small = innerWidth <= 600; // a phone: less travel, less waiting

  const show = () => {
    const scroll = scrollY;
    document.body.dataset.p = to;
    closeMore();
    $("#more").classList.toggle("cur", to === "play" || to === "maker" || to === "ledger");
    for (const a of $$<HTMLAnchorElement>("nav a")) {
      if (a.hash === `#${to}`) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    if (moved) scrollTo(0, 0);
    markScroll();
    draw(to);
    dispatchEvent(new CustomEvent("ombrelle:page", { detail: { scroll } }));
    if (openAfter) dispatchEvent(new CustomEvent("ombrelle:open", { detail: openAfter }));
    openAfter = undefined;
    if (moved && !still)
      $(`#${to}`).animate(
        [
          { opacity: 0, transform: `translateX(${dir * (small ? 22 : 70)}px)` },
          { opacity: 1, transform: "none" },
        ],
        { duration: small ? 260 : 560, delay: small ? 0 : 240, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" },
      );
  };
  if (!moved || still) return show();
  $(`#${from}`).animate(
    [
      { opacity: 1, transform: "none" },
      { opacity: 0, transform: small ? "none" : `translateX(${-dir * 50}px)` },
    ],
    { duration: small ? 80 : 170, easing: "ease-in" },
  ).onfinish = show;
}

/** The pages that don't fit in a phone's bar. */
function closeMore() {
  $("#moreMenu").hidden = true;
  $("#more").setAttribute("aria-expanded", "false");
}

export function startRouter(onPage: (p: Page) => void) {
  draw = onPage;
  $("#more").onclick = () => {
    const open = $("#moreMenu").hidden;
    $("#moreMenu").hidden = !open;
    $("#more").setAttribute("aria-expanded", String(open));
  };
  addEventListener("click", (e) => (e.target as Element).closest("#more") || closeMore());
  addEventListener("keydown", (e) => e.key === "Escape" && closeMore());
  addEventListener("hashchange", route);
  addEventListener("scroll", markScroll, { passive: true });
  route();
}
