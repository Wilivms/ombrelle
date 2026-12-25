// A minimal third-party Ombrelle maker, from nothing to quoting in one command:
//
//   node examples/maker-min/maker.ts https://<public https URL that reaches PORT>
//
// 1. key: examples/maker-min/.maker-secret (created on first run, mode 0600, git-ignored; MAKER_SECRET overrides)
// 2. test funds: friendbot XLM, a USDC trustline, then XLM -> USDC on the testnet DEX
// 3. deposit USDC (puts, bond) and XLM (covered calls) into its market vault
// 4. join_as_maker(quote key, URL), signed by this account: moves 100 USDC of the vault into a bond
//    (returned on leave); the rest of the vault is working capital for fills
// 5. serve POST /rfq and GET /health on PORT (default 8787)
// To stop quoting for good: `node examples/maker-min/maker.ts --leave` (leave_as_maker: the bond goes back
// to the vault; open positions still settle; withdraw the vault with maker_withdraw).
// Pricing: fixed 80 % vol Black-Scholes at the oracle spot, mid ± 15 %, puts and covered calls only. See docs/MAKERS.md.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Asset, Horizon, Keypair, Operation, TransactionBuilder, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Contract, loadDeployment, MARKET_ERRORS, PASSPHRASE, ROOT } from "../../shared/src/chain.ts";
import { quoteDigest, quoteToJson, signQuote, simulateRaw, type Quote } from "../../shared/src/quote.ts";

const VOL = 0.8, SPREAD = 0.15, TTL = 30; // 80 % vol, mid ± 15 %, quotes valid 30 s
const SWAP_XLM = Number(process.env.SWAP_XLM ?? 500), KEEP_XLM = 1000, VAULT_XLM = Number(process.env.VAULT_XLM ?? 3000);
const LEAVE = process.argv[2] === "--leave";
const url = (process.argv[2] ?? process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
// no URL yet (a host that learns its own URL after the first deploy): serve, don't join
const SERVE_ONLY = !LEAVE && !url;
if (!LEAVE && !SERVE_ONLY && !/^https:\/\/[^/]+/.test(url)) throw new Error("usage: node examples/maker-min/maker.ts https://<public URL>  (the market only accepts https)");
const d = loadDeployment();
const keyFile = join(ROOT, "examples", "maker-min", ".maker-secret");
if (!process.env.MAKER_SECRET && !existsSync(keyFile)) writeFileSync(keyFile, Keypair.random().secret() + "\n", { mode: 0o600 });
const key = Keypair.fromSecret(process.env.MAKER_SECRET ?? readFileSync(keyFile, "utf8").trim()); // this account also signs its quotes
const me = key.publicKey();
const say = (msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...f }));
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"); // the market's USDC (SAC ${d.usdc})

async function classic(op: xdr.Operation) {
  const tx = new TransactionBuilder(await horizon.loadAccount(me), { fee: "10000", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(60).build();
  tx.sign(key);
  return (await horizon.submitTransaction(tx)).hash;
}

async function setup() {
  say("maker account", { address: me, url });
  if (!(await horizon.loadAccount(me).then(() => true, () => false))) await fetch(`https://friendbot.stellar.org/?addr=${me}`, { signal: AbortSignal.timeout(60_000) }).then((r) => { if (!r.ok) throw new Error(`friendbot ${r.status}`); });
  const bal = async (a: "native" | "USDC") => Number((await horizon.loadAccount(me)).balances.find((b: any) => (a === "native" ? b.asset_type === "native" : b.asset_code === "USDC"))?.balance ?? NaN);
  if (Number.isNaN(await bal("USDC"))) say("trustline", { tx: await classic(Operation.changeTrust({ asset: USDC })) });
  const market = await Contract.connect(d.market, MARKET_ERRORS, key);
  const vault = async (t: string) => BigInt(await market.read("maker_balance", { maker: me, token: t }));
  if ((await vault(d.usdc)) < 300n * 10_000_000n && (await bal("USDC")) < 300)
    say("swap XLM -> USDC", { tx: await classic(Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: String(SWAP_XLM), destination: me, destAsset: USDC, destMin: "300" })) });
  const usdc = BigInt(Math.floor((await bal("USDC")) * 1e7));
  if (usdc > 0n) say("deposit USDC", { tx: (await market.send("maker_deposit", { maker: me, token: d.usdc, amount: usdc })).hash });
  if ((await vault(d.xlm)) === 0n && (await bal("native")) > VAULT_XLM + KEEP_XLM)
    say("deposit XLM", { tx: (await market.send("maker_deposit", { maker: me, token: d.xlm, amount: BigInt(VAULT_XLM) * 10_000_000n })).hash });
  const onChain = await market.read("maker_url", { maker: me });
  if (onChain !== url) say("join_as_maker", { tx: (await market.send("join_as_maker", { maker: me, quote_key: Buffer.from(key.rawPublicKey()), rfq_url: url })).hash });
  say("ready", { vault_usdc: Number(await vault(d.usdc)) / 1e7, vault_xlm: Number(await vault(d.xlm)) / 1e7 });
}

const readOnce = async (c: string, fn: string, n: number) => scValToNative(await simulateRaw(c, fn, [xdr.ScVal.scvU32(n)], me));
// the public RPC fails a read now and then: once more before giving up, unless the contract itself said no
const read = (c: string, fn: string, n: number) => readOnce(c, fn, n).catch((e) => { if (/Error\(Contract/.test(String(e?.message))) throw e; return readOnce(c, fn, n); });
const N = (x: number) => 0.5 * (1 + Math.sign(x) * Math.sqrt(1 - Math.exp((-2 * x * x) / Math.PI))); // normal cdf (approx.)
const bs = (S: number, K: number, T: number, call: boolean) => {
  const v = VOL * Math.sqrt(T), d1 = Math.log(S / K) / v + v / 2, d2 = d1 - v;
  return call ? S * N(d1) - K * N(d2) : K * N(-d2) - S * N(-d1);
};
// The gateway gives a maker 1.5 s. Nothing below is read while a taker waits: the series and the spot are read in the background.
const SERIES_URL = process.env.SERIES_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/series?status=live&limit=1000";
const seriesById = new Map<number, any>(); // a series never changes: one read each, from the contract
async function readSeries(id: number) {
  const s = seriesById.get(id) ?? await read(d.market, "series", id);
  seriesById.set(id, s);
  return s;
}
/** The public list only says which ids are live; what we price comes from the contract. */
async function loadSeries() {
  const r = await fetch(SERIES_URL, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`series list ${r.status}`);
  const live = new Set<number>(((await r.json()) as { series: { id: number }[] }).series.map((s) => s.id));
  for (const id of seriesById.keys()) if (!live.has(id)) seriesById.delete(id);
  for (const id of live) await readSeries(id).catch(() => {}); // a failed read is tried again in a minute, or when a taker asks
}
const spots = new Map<number, { spot: number; at: number }>();
const readSpot = async (asset: number) => {
  const spot = Number(await read(d.oracle_guard, "spot", asset)) / 1e14;
  spots.set(asset, { spot, at: Date.now() });
  return spot;
};
const spotOf = (asset: number) => { const s = spots.get(asset); return s && Date.now() - s.at < 20_000 ? s.spot : readSpot(asset); };
let nonce = BigInt(Date.now()) * 1000n;

async function quote(body: any) {
  const { instrument, side, size, taker = null } = body;
  if (!["Put", "CoveredCall"].includes(instrument?.type) || instrument.legs?.length !== 1) throw ["unsupported_instrument", "Put and CoveredCall only"];
  if (side !== "buy" && side !== "sell") throw ["unsupported_side", "buy and sell only"];
  const id = instrument.legs[0];
  const s = await readSeries(id).catch((e) => { throw /Error\(Contract/.test(String(e?.message)) ? ["unknown_series", "not listed"] : e; }); // listed less than a minute ago
  const now = Date.now() / 1000, T = (Number(s.expiry) - now) / 31_557_600;
  if (T * 31_557_600 < 600) throw ["too_close_to_expiry", "less than 10 min left"];
  if ((s.kind === 0) !== (instrument.type === "CoveredCall")) throw ["bad_instrument", "series kind does not match the instrument"];
  const spot = await spotOf(s.underlying);
  const mid = bs(spot, Number(s.strike) / 1e7, T, s.kind === 0);
  const unit = side === "buy" ? mid * (1 + SPREAD) : mid * (1 - SPREAD);
  const size7 = BigInt(Math.round(Number(size) * 1e7));
  const premium = BigInt((side === "buy" ? Math.ceil : Math.floor)(unit * Number(size7))); // stroops, rounded our way
  if (premium < 10_000n) throw ["premium_too_small", "increase size"]; // under 0.001 USDC: dust, not a price
  const q: Quote = { maker: me, instrument, side: side === "buy" ? 0 : 1, size: size7, premium, validUntil: Math.floor(now) + TTL,
    nonce: ++nonce, taker, underlying: s.underlying, expiry: Number(s.expiry) };
  return { quote: quoteToJson(q), signature: signQuote(d.market, q, key).toString("hex"), digest: quoteDigest(d.market, q).toString("hex"),
    market: d.market, valid_for_s: TTL, premium: (Number(premium) / 1e7).toFixed(7), unit_price: unit.toFixed(7), pricing: { spot, mid, vol: VOL }, degraded: false };
}

if (LEAVE) {
  const market = await Contract.connect(d.market, MARKET_ERRORS, key);
  say("leave_as_maker", { tx: (await market.send("leave_as_maker", { maker: me })).hash });
  say("left", { vault_usdc: Number(await market.read("maker_balance", { maker: me, token: d.usdc })) / 1e7, bond: Number(await market.read("maker_bond", { maker: me })) / 1e7 });
  process.exit(0);
}
if (SERVE_ONLY) say("no PUBLIC_URL: serving without joining");
else if (!process.env.SKIP_SETUP) await setup();
const background = (what: string, f: () => Promise<unknown>) => () => f().catch((e) => say(`${what} read failed`, { error: String(e?.message ?? e).slice(0, 160) }));
for (const asset of [0, 1]) {
  const spot = background(`spot ${asset}`, () => readSpot(asset));
  await spot();
  setInterval(spot, 8000);
}
// a program's first quotes are its slowest (code not compiled yet): make them now, not for a taker
const [first] = await fetch(SERIES_URL, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).then((j: any) => j.series.filter((s: any) => s.kind === "put").slice(-1), () => []);
if (first) for (let i = 0; i < 20; i++) await quote({ instrument: { type: "Put", legs: [first.id] }, side: "buy", size: "1000" }).catch(() => {});
let loading = false;
const series = async () => { if (!loading) { loading = true; await background("series", loadSeries)(); loading = false; } };
createServer(async (req, res) => {
  const send = (code: number, b: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, maker: me, market: d.market, operator: "Ombrelle team (examples/maker-min, self-registered)" });
  if (req.method !== "POST" || req.url !== "/rfq") return send(404, { error: "not_found" });
  let raw = "";
  for await (const c of req) if ((raw += c).length > 8192) return send(413, { error: "too_large" });
  try {
    send(200, await quote(JSON.parse(raw)));
  } catch (e) {
    if (Array.isArray(e)) return send(422, { detail: { error: e[0], detail: e[1] } });
    const error = String((e as Error)?.message ?? e).slice(0, 300);
    say("quote failed", { error, request: raw.slice(0, 300) }); // the gateway only sees "500": the reason must be in the log
    send(500, { error });
  }
}).listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? "127.0.0.1", () => {
  say("serving", { port: Number(process.env.PORT ?? 8787) });
  void series();
  setInterval(series, 60_000);
});
