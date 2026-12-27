/**
 * The built site in a real browser, on a computer and on a phone: every page opens on live testnet data without an error,
 * nothing overflows, axe finds no accessibility fault, and a loan typed on Loans becomes a signed quote.
 *
 *   npm run build && npm run check:browser        (needs `npx playwright install chromium` once)
 *
 * dist/ is served under the site's own address, with the headers of vercel.json, so the security policy is tested too.
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { chromium } from "playwright";

const SITE = "https://ombrelle.vercel.app";
const DIST = join(import.meta.dirname, "../dist");
const HEADERS = Object.fromEntries(
  JSON.parse(readFileSync(join(DIST, "../vercel.json"), "utf8")).headers[1].headers.map((h: any) => [h.key, h.value]),
);
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".webp": "image/webp", ".jpg": "image/jpeg", ".png": "image/png" }; // prettier-ignore
const PAGES = ["home", "play", "trade", "protect", "loans", "maker", "positions", "ledger"];

let failed = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok   " : "FAIL "} ${what}`);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
for (const [device, viewport] of [
  ["computer", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce", ignoreHTTPSErrors: !!process.env.HTTPS_PROXY });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route(`${SITE}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = join(DIST, path === "/" ? "index.html" : path);
    if (!existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({
      body: readFileSync(file),
      headers: { ...HEADERS, "content-type": TYPES[extname(file)] ?? "application/octet-stream" },
    });
  });
  await page.goto(SITE);
  await page.waitForSelector("body.loaded", { timeout: 60_000 });

  for (const name of PAGES) {
    await page.evaluate((p) => void (location.hash = p), name);
    await page.waitForSelector(`body[data-p=${name}] #${name}`, { state: "visible" });
    await page.waitForTimeout(1200);
    // on a phone the sections after the first are folded: check them open
    for (const fold of await page
      .locator(`#${name} .fold[aria-expanded=false]:visible`)
      .all()
      .then((all) => all.reverse()))
      await fold.click();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(wide <= 0, `${device}, ${name}: nothing overflows${wide > 0 ? `, except by ${wide} px` : ""}`);
    // the footer's white text is on the sea, which is drawn on a canvas: axe only sees the sand colour behind it
    const { violations } = await new AxeBuilder({ page })
      .exclude(".foot")
      .include(`#${name}`)
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    const found = violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target} ${n.any[0]?.message ?? ""}`).join(" | ")}`);
    check(!found.length, `${device}, ${name}: accessibility${found.length ? `\n        ${found.join("\n        ")}` : ""}`);
  }

  if (device === "phone") {
    await page.click("#more");
    await page.click('#moreMenu a[href="#maker"]');
    await page.waitForSelector("body[data-p=maker]");
    check(await page.locator("#moreMenu").isHidden(), "phone: the More menu opens a page and closes");
  }
  await page.evaluate(() => void (location.hash = "loans"));
  await page.fill("#ln-xlm", "20000");
  await page.fill("#ln-usdc", "1500");
  await page.click("#lnOut [data-do=trade]");
  await page.waitForSelector("#tick [data-do=ask]");
  await page.click("#tick [data-do=ask]");
  const signed = await page.waitForSelector("#tick [data-do=buy]", { timeout: 30_000 }).then(
    () => true,
    () => false,
  );
  check(signed, `${device}: a loan typed on Loans gets a signed quote`);
  check(!errors.length, `${device}: no script error${errors.length ? `: ${errors[0].slice(0, 200)}` : ""}`);
  await context.close();
}
await browser.close();
console.log(failed ? `\n${failed} failed` : "\nThe site works in a browser");
process.exit(failed ? 1 : 0);
