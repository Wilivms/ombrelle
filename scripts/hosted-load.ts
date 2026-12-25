// 20 hosted makers and 4 outside ones, really joined on a private network, answering RFQs in parallel (DECISIONS E26).
//
//   SETUP_ONLY=1 scripts/drill-local.sh                      # private network, market, oracles
//   INDEXER_PORT=8782 STELLAR_NETWORK=local HOSTED_URL=https://hosted.example node indexer/src/main.ts
//   the hosted-maker service on HOSTED_LOCAL, with that network's contracts, PUBLIC_URL=https://hosted.example, INTERNAL_TOKEN=load
//   STELLAR_NETWORK=local node scripts/hosted-load.ts        # joins the makers once (state in $TMPDIR), then measures
//
// Real: accounts, vaults, joins, discovery, the hosted service, signature and vault checks. Not real: the hosted service
// is reached over http on this machine (no TLS, no internet), and the outside makers sign a fixed price in this process.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Asset, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { Contract, loadDeployment, MARKET_ERRORS, NETWORK, PASSPHRASE, signer } from "../shared/src/chain.ts";
import { chainVaultReader, indexerOpenList, requestQuoteSafe, vaultCheck } from "../shared/src/openmakers.ts";
import { quoteToJson, signQuote } from "../shared/src/quote.ts";

if (NETWORK !== "local") throw new Error("private network only: STELLAR_NETWORK=local");
const none = join(tmpdir(), "no-team-makers.json");
writeFileSync(none, JSON.stringify({ makers: [] }));
process.env.MAKERS_FILE = none; // the team's makers are other processes: only the self-registered path is measured
const { liveAggregator } = await import("../shared/src/makers.ts");

const HOSTED = process.env.HOSTED_LOCAL ?? "http://127.0.0.1:8799", INDEXER = process.env.INDEXER_URL ?? "http://127.0.0.1:8782", BASE = "https://hosted.example";
const N = 20, OUTSIDE = 4, S = 10_000_000n;
const d = loadDeployment(), admin = signer("ombrelle-admin"), keeper = signer("ombrelle-keeper");
const stateFile = join(tmpdir(), `hosted-load-${d.market}.json`);
const j = async (url: string, body?: unknown) => {
  const r = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-ombrelle-internal": "load" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url} ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.json() as any;
};

async function setup() {
  const makers = Array.from({ length: N + OUTSIDE }, () => Keypair.random());
  const horizon = new Horizon.Server("http://localhost:8000", { allowHttp: true }), usdc = new Asset("USDC", admin.publicKey());
  const classic = async (ops: any[], signers: Keypair[]) => {
    const b = new TransactionBuilder(await horizon.loadAccount(admin.publicKey()), { fee: "10000", networkPassphrase: PASSPHRASE });
    ops.forEach((o) => b.addOperation(o));
    const tx = b.setTimeout(60).build();
    tx.sign(...signers);
    await horizon.submitTransaction(tx);
  };
  for (let i = 0; i < makers.length; i += 12) {
    const some = makers.slice(i, i + 12);
    await classic(some.flatMap((k) => [
      Operation.createAccount({ destination: k.publicKey(), startingBalance: "200" }), Operation.changeTrust({ asset: usdc, source: k.publicKey() }),
      Operation.payment({ destination: k.publicKey(), asset: usdc, amount: "1000" }),
    ]), [admin, ...some]);
  }
  const rules = (n: number) => ({ assets: ["XLM"], instruments: ["Put"], sides: ["sell"], vol_markup_pct: n, half_spread_pct: 5 + (n % 7), max_quote_usdc: 200, max_in_use_usdc: 800, max_tenor_days: 7, paused: false });
  const queue = makers.map((k, i) => ({ k, i }));
  const joinOne = async ({ k, i }: (typeof queue)[number]) => {
    const m = await Contract.connect(d.market, MARKET_ERRORS, k), me = k.publicKey();
    await m.send("maker_deposit", { maker: me, token: d.usdc, amount: 900n * S });
    const v = i < N ? await j(`${HOSTED}/versions`, { owner: me, rules: rules(i) }) : { quote_key: Buffer.from(k.rawPublicKey()).toString("hex"), rfq_url: `https://outside-${i - N}.example` };
    await m.send("join_as_maker", { maker: me, quote_key: Buffer.from(v.quote_key, "hex"), rfq_url: v.rfq_url });
  };
  // three at a time: the quickstart node refuses more simulations than that at once
  await Promise.all([0, 1, 2].map(async () => { for (let x; (x = queue.shift()); ) await joinOne(x); }));
  const market = await Contract.connect(d.market, MARKET_ERRORS, keeper), day = Math.floor(Date.now() / 86_400_000), series: any[] = [];
  for (const days of [2, 4, 6]) for (const strike of [1_100_000n, 1_150_000n, 1_200_000n]) {
    const expiry = (day + days) * 86_400 + 28_800;
    series.push({ id: Number((await market.send("list_series", { underlying: 0, kind: 1, strike, expiry: BigInt(expiry) })).result), expiry });
  }
  writeFileSync(stateFile, JSON.stringify({ secrets: makers.map((k) => k.secret()), series }), { mode: 0o600 });
}
if (!existsSync(stateFile)) await setup();
const { secrets, series } = JSON.parse(readFileSync(stateFile, "utf8")) as { secrets: string[]; series: { id: number; expiry: number }[] };
const outside = secrets.slice(N).map((s) => Keypair.fromSecret(s));
for (let i = 0; ; i++) {
  const [h, list] = await Promise.all([j(`${HOSTED}/health`), j(`${INDEXER}/makers?open=1`)]);
  if (h.ok && h.live === N && list.makers.length === N + OUTSIDE) break;
  if (i > 60) throw new Error(`not ready: ${JSON.stringify(h)} ${list.makers.length} listed`);
  await new Promise((r) => setTimeout(r, 2000));
}

// a private node answers in a few ms; testnet's public one takes about 120
const rpcDelay = Number(process.env.RPC_DELAY_MS ?? 120), plainFetch = globalThis.fetch;
globalThis.fetch = (async (u: any, o: any) => {
  if (String(u?.url ?? u).includes(":8000")) await new Promise((r) => setTimeout(r, rpcDelay));
  return plainFetch(u, o);
}) as typeof fetch;

let nonce = BigInt(Date.now()) * 1000n;
const transport = (u: URL, _a: unknown, body: string | null, o: { signal: AbortSignal }): Promise<{ status: number; headers: any; body: string }> => {
  const n = u.hostname.match(/^outside-(\d+)\./)?.[1];
  if (n !== undefined) {
    const r = JSON.parse(body!), k = outside[Number(n)], s = series.find((x) => x.id === r.instrument.legs[0])!;
    const q = { maker: k.publicKey(), instrument: r.instrument, side: 0 as const, size: BigInt(Math.round(Number(r.size) * 1e7)), premium: 5n * S, validUntil: Math.floor(Date.now() / 1000) + 30, nonce: ++nonce, taker: null, underlying: 0 as const, expiry: s.expiry };
    return Promise.resolve({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ quote: quoteToJson(q), signature: signQuote(d.market, q, k).toString("hex"), market: d.market }) });
  }
  return new Promise((ok, no) => {
    const req = request(HOSTED + u.pathname, { method: "POST", headers: { "content-type": "application/json" }, signal: o.signal, agent: false }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: t })).on("error", no);
    });
    req.on("error", no).end(body ?? undefined);
  });
};
const source = admin.publicKey(), tokens = { usdc: d.usdc, xlm: d.xlm };
const agg = liveAggregator(d.market, source, { openList: indexerOpenList(INDEXER), readVault: chainVaultReader(d.market, source, tokens), hostedBase: BASE, checkOpenQuote: vaultCheck(d.market, source, tokens) });
const hostedMs: number[] = [];
(agg.opts as any).fetchOpenQuote = async (req: any, url: string, signal: AbortSignal) => {
  const t = performance.now();
  const r = await requestQuoteSafe(req, url, signal, { timeoutMs: 1500, resolve: async () => [{ address: "93.184.216.34", family: 4 }], transport: transport as any });
  if (url.startsWith(BASE)) hostedMs.push(performance.now() - t);
  return r;
};
const pct = (x: number[], p: number) => Math.round([...x].sort((a, b) => a - b)[Math.min(x.length - 1, Math.floor(x.length * p))] ?? NaN);
for (const parallel of (process.env.PARALLEL ?? "1,5,10,20").split(",").map(Number)) {
  const total = Math.max(40, parallel * 10), ms: number[] = [], drops: Record<string, number> = {}, seen = new Map<string, number>();
  let left = total, hosted = 0, out = 0, noQuote = 0;
  hostedMs.length = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (left-- > 0) {
      const s = series[Math.floor(Math.random() * series.length)], t = performance.now();
      const r = await agg.request({ instrument: { type: "Put", legs: [s.id] }, side: "buy", size: "100", taker: null } as any);
      ms.push(performance.now() - t);
      if (!r.winner) noQuote++;
      for (const q of r.quotes) (q.makerName.startsWith("Hosted") ? hosted++ : out++, seen.set(q.makerId, (seen.get(q.makerId) ?? 0) + 1));
      for (const x of r.dropped) { const k = `${x.kind}: ${x.reason.slice(0, 60)}`; drops[k] = (drops[k] ?? 0) + 1; }
    }
  }));
  console.log(JSON.stringify({ parallel, rfqs: total, per_s: +(total / ((performance.now() - t0) / 1000)).toFixed(1), rfq_ms: { p50: pct(ms, 0.5), p95: pct(ms, 0.95), max: pct(ms, 1) },
    hosted_quote_ms: { p50: pct(hostedMs, 0.5), p95: pct(hostedMs, 0.95), max: pct(hostedMs, 1) }, hosted_per_rfq: +(hosted / total).toFixed(2), outside_per_rfq: +(out / total).toFixed(2), makers_seen: seen.size, no_quote: noQuote, drops }));
}
