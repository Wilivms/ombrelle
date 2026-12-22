// Open maker registration end to end (join_as_maker, DECISIONS E18), on the
// local drill network or testnet. The maker identity must hold XLM and USDC.
//   node scripts/open-maker-drill.mjs <maker identity> [rfq url]
// 99 USDC in the vault: join refused (bond) → 300 USDC: join → its own signed
// quote filled on a TEST MODE series → a withdrawal under the bond refused →
// leave_as_maker → everything withdrawn.
import { Keypair } from "@stellar/stellar-sdk";
import { address, deployment, explorer, invoke, secret } from "./lib/cli.mjs";
import { KIND, quoteAndFill } from "./lib/quote.mjs";

const id = process.argv[2] ?? "ombrelle-drill-maker";
const url = process.argv[3] ?? "https://drill-maker.example/rfq";
const d = deployment();
const me = address(id);
const key = Buffer.from(Keypair.fromSecret(secret(id)).rawPublicKey()).toString("hex");
const U = (x) => String(BigInt(Math.round(x * 1e7)));
const log = (label, r) => console.log(`${label}${r?.hash ? ` ${explorer(r.hash)}` : ""}`);
const refused = (label, fn, code) => {
  try {
    fn();
  } catch (e) {
    if (String(e.message).includes(`#${code}`)) return console.log(`${label}: refused (#${code}) as expected`);
    throw e;
  }
  throw new Error(`${label}: accepted, expected error #${code}`);
};
const join = () => invoke(id, d.market, "join_as_maker", { maker: me, quote_key: key, rfq_url: url });

log("deposit 99 USDC", invoke(id, d.market, "maker_deposit", { maker: me, token: d.usdc, amount: U(99) }));
refused("join with 99 USDC free", join, 32);
log("deposit 201 USDC", invoke(id, d.market, "maker_deposit", { maker: me, token: d.usdc, amount: U(201) }));
log(`join_as_maker ${url}`, join());
const onChain = invoke(id, d.market, "maker_url", { maker: me }, { send: "no" }).result;
if (onChain !== url) throw new Error(`maker_url is ${onChain}`);

const spot14 = BigInt(invoke(id, d.oracle_guard, "spot", { underlying: 0 }, { send: "no" }).result);
const strike = ((spot14 / 10_000_000n / 1000n) * 1000n).toString(); // ~spot, 0.0001 tick
const expiry = Math.ceil((Date.now() / 1000 + 20 * 60) / 300) * 300;
const s = invoke("ombrelle-admin", d.market, "list_test_series", { underlying: 0, kind: KIND.Put, strike, expiry });
log(`test series ${s.result}`, s);
const fill = quoteAndFill({ instrument: { Put: s.result }, side: "TakerBuys", size: 100, premium: 0.5, maker: me, signerId: id });
log(`its quote filled: position ${fill.positionId}`, fill);
if (invoke(id, d.market, "maker_url", { maker: me }, { send: "no" }).result !== url) throw new Error("no longer a maker after a fill");
console.log("still a maker after the fill (fills never check the bond)");

const vault = () => BigInt(invoke(id, d.market, "maker_balance", { maker: me, token: d.usdc }, { send: "no" }).result);
const free = vault();
refused("withdraw under the 100 USDC bond", () => invoke(id, d.market, "maker_withdraw", { maker: me, token: d.usdc, amount: String(free - 999_999_999n) }), 32);
log("leave_as_maker", invoke(id, d.market, "leave_as_maker", { maker: me }));
log(`withdraw all ${Number(free) / 1e7} USDC`, invoke(id, d.market, "maker_withdraw", { maker: me, token: d.usdc, amount: String(free) }));
console.log(`open maker drill passed (maker ${me})`);
