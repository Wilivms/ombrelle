import { esc } from "./format.ts";

export const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!;
export const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [
  ...root.querySelectorAll<T>(selector),
];
export const still = matchMedia("(prefers-reduced-motion:reduce)").matches;

const painted = new WeakMap<Element, string>();
/** Write `html` in `el` only when it changed, and leave the keyboard where it was. */
export function paint(el: HTMLElement, html: string) {
  if (painted.get(el) === html) return;
  const at = el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  el.innerHTML = html;
  painted.set(el, html);
  if (!at || at === el) return;
  const same = at.id
    ? `#${at.id}`
    : Object.entries(at.dataset)
        .map(([k, v]) => `[data-${k}="${CSS.escape(v!)}"]`)
        .join("");
  const next = same && el.querySelector<HTMLElement>(same);
  if (!next) el.tabIndex = -1;
  (next || el).focus({ preventScroll: true });
}

/** Tell a screen reader what just happened. */
export function tell(text: string) {
  const el = $("#status");
  if (el.textContent !== text) el.textContent = text;
}

/** The parasol mark, seen from above. `lit` gores of eight are drawn: it doubles as the 30 s quote clock. */
export function parasol(size: number, lit = 8): string {
  const point = (r: number, angle: number) => `${(20 + r * Math.cos(angle)).toFixed(2)} ${(20 + r * Math.sin(angle)).toFixed(2)}`;
  let gores = "";
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4 - Math.PI / 2;
    const on = i < lit;
    gores += `<path d="M20 20L${point(18, a)}Q${point(18.6, a + Math.PI / 8)} ${point(18, a + Math.PI / 4)}Z" fill="${on ? (i % 2 ? "#fff" : "#ffd900") : "transparent"}" stroke="#0b2239" stroke-opacity="${on ? 1 : 0.22}" stroke-width="1.4" stroke-linejoin="round"/>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 40 40" aria-hidden="true" style="display:block">${gores}<circle cx="20" cy="20" r="2.4" fill="#0b2239"/></svg>`;
}

/** Write `text` in `el`, its digits rolling from the previous value. */
export function roll(el: HTMLElement, text: string) {
  if (el.dataset.v === text) return;
  el.dataset.v = text;
  if (still) {
    el.textContent = text;
    return;
  }
  const old = $$<HTMLElement>(".roll>span", el).map((s) => Number(s.dataset.n));
  const digits = Array.from({ length: 10 }, (_, n) => `<b style="height:1.1em">${n}</b>`).join("");
  const cell = (c: string, i: number) =>
    /\d/.test(c)
      ? `<span data-n="${c}"><b style="transform:translateY(${-(old[i] >= 0 ? old[i] : Number(c)) * 1.1}em)">${digits}</b></span>`
      : `<span data-n="-1">${esc(c)}</span>`;
  el.innerHTML = `<span class="vh">${esc(text)}</span><span class="roll" aria-hidden="true">${[...text].map(cell).join("")}</span>`;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      for (const s of $$<HTMLElement>(".roll>span", el))
        if (Number(s.dataset.n) >= 0)
          (s.firstChild as HTMLElement).style.transform = `translateY(${-Number(s.dataset.n) * 1.1}em)`;
    }),
  );
}

/** Segmented control with a sliding thumb. Safe to call again with new items. */
export function segmented<T extends string | number>(
  el: HTMLElement,
  items: [T, string][],
  value: T,
  onPick: (value: T) => void,
) {
  const key = JSON.stringify(items);
  if (el.dataset.items === key)
    for (const b of $$("button", el)) b.setAttribute("aria-pressed", String(items[Number(b.dataset.i)][0] === value));
  else {
    // new buttons only when the choices change: otherwise the thumb would jump instead of sliding
    el.dataset.items = key;
    el.innerHTML =
      "<i></i>" +
      items
        .map(([v, label], i) => `<button type="button" data-i="${i}" aria-pressed="${v === value}">${esc(label)}</button>`)
        .join("");
  }
  const move = () => {
    const on = $("[aria-pressed=true]", el);
    const thumb = $("i", el);
    if (!on?.offsetWidth) return;
    thumb.style.width = `${on.offsetWidth}px`;
    thumb.style.transform = `translateX(${on.offsetLeft}px)`;
  };
  el.onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    for (const x of $$("button", el)) x.setAttribute("aria-pressed", String(x === b));
    move();
    onPick(items[Number(b.dataset.i)][0]);
  };
  move();
  if (!el.dataset.seg) {
    el.dataset.seg = "1";
    new ResizeObserver(() => el.dispatchEvent(new Event("remeasure"))).observe(el);
  }
  el.onresize = null;
  el.removeEventListener("remeasure", (el as any)._move);
  (el as any)._move = move;
  el.addEventListener("remeasure", move);
}

export const link = (href: string, text: string) =>
  `<a class="tx" href="${href}" target="_blank" rel="noopener">${esc(text)}</a>`;
