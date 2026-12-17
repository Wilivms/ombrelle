// A minimal Ombrelle maker: fixed vol, fixed spread around the model mid at the
// oracle spot. Puts and covered calls only. See docs/MAKERS.md.
//   MAKER_SECRET=S... PORT=8787 node examples/maker-min/maker.ts
import { createServer } from "node:http";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, signer } from "../../shared/src/chain.ts";
import { quoteDigest, quoteToJson, signQuote, simulateRaw, type Quote } from "../../shared/src/quote.ts";

const VOL = 0.8, SPREAD = 0.15, TTL = 30; // 80 % vol, mid ± 15 %, quotes valid 30 s
const d = loadDeployment();
const key = signer("ombrelle-mmin", "MAKER_SECRET"); // here the maker account signs its own quotes
const read = async (c: string, fn: string, n: number) => scValToNative(await simulateRaw(c, fn, [xdr.ScVal.scvU32(n)], d.admin));
const N = (x: number) => 0.5 * (1 + Math.sign(x) * Math.sqrt(1 - Math.exp((-2 * x * x) / Math.PI))); // normal cdf (approx.)
const bs = (S: number, K: number, T: number, call: boolean) => {
  const v = VOL * Math.sqrt(T), d1 = Math.log(S / K) / v + v / 2, d2 = d1 - v;
  return call ? S * N(d1) - K * N(d2) : K * N(-d2) - S * N(-d1);
};
let nonce = BigInt(Date.now()) * 1000n;

async function quote(body: any) {
  const { instrument, side, size, taker = null } = body;
  if (!["Put", "CoveredCall"].includes(instrument?.type) || instrument.legs?.length !== 1) throw ["unsupported_instrument", "Put and CoveredCall only"];
  const s = await read(d.market, "series", instrument.legs[0]);
  const now = Date.now() / 1000, T = (Number(s.expiry) - now) / 31_557_600;
  if (T * 31_557_600 < 600) throw ["too_close_to_expiry", "less than 10 min left"];
  if ((s.kind === 0) !== (instrument.type === "CoveredCall")) throw ["bad_instrument", "series kind does not match the instrument"];
  const spot = Number(await read(d.oracle_guard, "spot", s.underlying)) / 1e14;
  const mid = bs(spot, Number(s.strike) / 1e7, T, s.kind === 0);
  const unit = side === "buy" ? mid * (1 + SPREAD) : mid * (1 - SPREAD);
  const size7 = BigInt(Math.round(Number(size) * 1e7));
  const premium = BigInt((side === "buy" ? Math.ceil : Math.floor)(unit * Number(size7))); // stroops, rounded our way
  if (premium <= 0n) throw ["premium_too_small", "increase size"];
  const q: Quote = { maker: key.publicKey(), instrument, side: side === "buy" ? 0 : 1, size: size7, premium, validUntil: Math.floor(now) + TTL,
    nonce: ++nonce, taker, underlying: s.underlying, expiry: Number(s.expiry) };
  return { quote: quoteToJson(q), signature: signQuote(d.market, q, key).toString("hex"), digest: quoteDigest(d.market, q).toString("hex"),
    market: d.market, valid_for_s: TTL, premium: (Number(premium) / 1e7).toFixed(7), unit_price: unit.toFixed(7), pricing: { spot, mid, vol: VOL }, degraded: false };
}

createServer(async (req, res) => {
  const send = (code: number, b: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, maker: key.publicKey(), market: d.market });
  if (req.method !== "POST" || req.url !== "/rfq") return send(404, { error: "not_found" });
  let raw = "";
  for await (const c of req) raw += c;
  try {
    send(200, await quote(JSON.parse(raw)));
  } catch (e) {
    Array.isArray(e) ? send(422, { detail: { error: e[0], detail: e[1] } }) : send(500, { error: String((e as Error).message) });
  }
}).listen(Number(process.env.PORT ?? 8787), "127.0.0.1");
