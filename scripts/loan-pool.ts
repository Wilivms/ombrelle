// The lending pool the loan guard repays (docs/loan-guard.md): Blend v2.1's own code on testnet, unmodified, lending
// Circle's test USDC against XLM. Blend's public test pool lends another test USDC, which our options can't pay.
//
//   node scripts/loan-pool.ts [usdc_to_lend] [--keep]   # deploys what is missing, then checks; safe to run again
//                                                      # --keep: pays the contracts' rent until 15 March 2027
//
// Needs funded CLI identities: `loan-deployer` (created if missing). Everything is written to
// deployments/testnet-loans.json. We deploy by hash, so the code can't differ: Blend uploaded the pool, the
// factory and the backstop; Comet v1.1, the backstop's token since v2.1, is copied from Blend's mainnet contract. The pool's prices are Reflector's (contracts/loan_oracle). Its backstop holds test tokens we issue:
// it only has to exist for Blend to open the pool.
import { Address, Asset, Contract, hash, Keypair, nativeToScVal, Networks, Operation, rpc, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDeployment, PASSPHRASE, ROOT, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { struct } from "../shared/src/smartaccount.ts";

const d = loadDeployment();
const OUT = join(ROOT, "deployments", "testnet-loans.json");
const rec: any = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { network: "testnet", txs: {} };
const save = () => writeFileSync(OUT, JSON.stringify(rec, null, 2) + "\n");
/** SHA-256 of the code Blend v2.1 runs on mainnet (docs.blend.capital/mainnet-deployments), read there on 26 December 2026. v2.1 keeps
 *  v2's pool, factory and backstop, and replaces the backstop's token: Comet v1.0 (8abc2891…) had an accounting bug. */
export const BLEND = {
  comet: "d735c3395f59510172cf5cf838823a1389b97cfec6bf24e580e9bd77d2b3e687",
  factory: "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9",
  backstop: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2",
  pool: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
};
const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const EMITTER = "CC3WJVJINN4E3LPMNTWKK7LQZLYDQMZHZA7EZGXATPHHBPKNZRIO3KZ6"; // Blend's own on testnet; never called here
const U = 10_000_000n;

const ID = "loan-deployer";
if (spawnSync("stellar", ["keys", "address", ID]).status !== 0) spawnSync("stellar", ["keys", "generate", ID, "--network", "testnet", "--fund"]);
const kp: Keypair = signer(ID);
const me = kp.publicKey();
const server = rpcServer();

const addr = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const salt = (name: string) => Buffer.from(hash(Buffer.from(`ombrelle-loans-v2.1-${name}`)));

async function submit(op: xdr.Operation) {
  const acct = await server.getAccount(me);
  let tx = new TransactionBuilder(acct, { fee: "100000", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(120).build();
  const type = (op as any).body?.type ?? "";
  if (/invokeHostFunction/i.test(String(type)) || tx.operations[0].type === "invokeHostFunction") {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error.slice(0, 900));
    tx = rpc.assembleTransaction(tx, sim).build();
  }
  tx.sign(kp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`refused: ${JSON.stringify(sent.errorResult)}`);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(`failed: ${txUrl(sent.hash)}`);
  return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
}
/** Once per name: a second run skips what is recorded. */
async function step(name: string, op: () => xdr.Operation | Promise<xdr.Operation>): Promise<any> {
  if (rec.txs[name]) return null;
  const r = await submit(await op());
  rec.txs[name] = r.hash;
  save();
  console.log(name.padEnd(28), r.hash);
  return r.value;
}
const call = (contract: string, fn: string, args: xdr.ScVal[]) => Operation.invokeContractFunction({ contract, function: fn, args });
const create = (wasm: string, name: string, args: xdr.ScVal[]) =>
  Operation.createCustomContract({ address: new Address(me), wasmHash: Buffer.from(wasm, "hex"), salt: salt(name), constructorArgs: args });
/** The address a deploy from this account with this salt gives. */
const idOf = (name: string) => {
  const pre = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASSPHRASE)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(me).toScAddress(), salt: salt(name) })),
    }),
  );
  return Address.contract(Buffer.from(hash(pre.toXDR()))).toString();
};

// ------------------------------------------------------------------ prices
rec.deployer = me;
if (!rec.oracle) {
  const wasm = join(ROOT, "target/wasm32v1-none/release/loan_oracle.wasm");
  const up = spawnSync("stellar", ["contract", "upload", "--network", "testnet", "--source", ID, "--wasm", wasm], { encoding: "utf8" });
  if (up.status !== 0) throw new Error(up.stderr);
  rec.oracle_wasm = up.stdout.trim().split("\n").at(-1);
  const symbols = xdr.ScVal.scvMap(
    [[d.usdc, "USDC"], [d.xlm, "XLM"]]
      .map(([a, s]) => new xdr.ScMapEntry({ key: addr(a), val: xdr.ScVal.scvSymbol(s) }))
      .sort((a: any, b: any) => Buffer.compare(a.key.toXDR(), b.key.toXDR())),
  );
  await step("deploy_oracle", () => create(rec.oracle_wasm, "oracle", [addr(REFLECTOR), symbols]));
  rec.oracle = idOf("oracle");
  save();
}

// ------------------------------------------------------------------ Blend: backstop token, factory, backstop
const [oBLND, oUSD] = [new Asset("tBLND", me), new Asset("tUSD", me)];
await step("token_blnd", () => Operation.createStellarAssetContract({ asset: oBLND }));
await step("token_usd", () => Operation.createStellarAssetContract({ asset: oUSD }));
const [blnd, usd] = [oBLND.contractId(PASSPHRASE), oUSD.contractId(PASSPHRASE)];
Object.assign(rec, { comet: idOf("comet"), factory: idOf("factory"), backstop: idOf("backstop"), backstop_tokens: { blnd, usd } });
save();
const COMET_MAINNET = "CASYAKK3SHDN6S2E6IUOBVRXT3KKPVQCVQO4GNBDTVE6XZQQMW4UMIHE"; // Blend v2.1's BLND:USDC pool
if (!rec.txs.deploy_comet) {
  const file = join(tmpdir(), "comet-v1.1.wasm");
  const cli = (...a: string[]) => {
    const r = spawnSync("stellar", ["contract", ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr.slice(-400));
    return r.stdout.trim();
  };
  cli("fetch", "--id", COMET_MAINNET, "--rpc-url", process.env.MAINNET_RPC_URL ?? "https://mainnet.sorobanrpc.com", "--network-passphrase", Networks.PUBLIC, "--out-file", file);
  const sha = Buffer.from(hash(readFileSync(file))).toString("hex");
  if (sha !== BLEND.comet) throw new Error(`mainnet's Comet is now ${sha}`);
  if (cli("upload", "--network", "testnet", "--source", ID, "--wasm", file).split("\n").at(-1) !== sha) throw new Error("upload: wrong hash");
}
await step("deploy_comet", () => create(BLEND.comet, "comet", []));
const until = (await server.getLatestLedger()).sequence + 17_280;
for (const [n, t] of [["blnd", blnd], ["usd", usd]] as const)
  await step(`approve_${n}`, () => call(t, "approve", [addr(me), addr(rec.comet), i128(10n ** 17n), u32(until)]));
await step("comet_init", () =>
  call(rec.comet, "init", [addr(me), vec([addr(blnd), addr(usd)]), vec([i128(8_000_000n), i128(2_000_000n)]), vec([i128(1_000n * U), i128(25n * U)]), i128(30_000n)]));
const LP = 1_000_000n * U; // far over Blend's 100k threshold
await step("comet_join", () => call(rec.comet, "join_pool", [i128(LP), vec([i128(11n * LP), i128(LP)]), addr(me)]));
await step("deploy_factory", () => create(BLEND.factory, "factory", [struct({ backstop: addr(rec.backstop), blnd_id: addr(blnd), pool_hash: bytes(BLEND.pool) })]));
await step("deploy_backstop", () => create(BLEND.backstop, "backstop", [addr(rec.comet), addr(EMITTER), addr(blnd), addr(usd), addr(rec.factory), vec([])]));

// ------------------------------------------------------------------ the pool: Fixed v2.1's factors and rates (mainnet, 2026-12-26)
if (!rec.pool) {
  const v = await step("deploy_pool", () =>
    call(rec.factory, "deploy", [addr(me), xdr.ScVal.scvString("Ombrelle loans v2.1 (testnet)"), xdr.ScVal.scvBytes(salt("pool")), addr(rec.oracle), u32(1_000_000), u32(4), i128(0n)]));
  rec.pool = String(v);
  save();
}
const reserve = (index: number, c: number, l: number) =>
  struct({
    index: u32(index), decimals: u32(7), c_factor: u32(c), l_factor: u32(l), util: u32(8_000_000), max_util: u32(9_500_000), r_base: u32(50_000), r_one: u32(500_000),
    r_two: u32(5_000_000), r_three: u32(15_000_000), reactivity: u32(20), supply_cap: i128(10n ** 18n), enabled: xdr.ScVal.scvBool(true),
  });
for (const [n, token, i, c, l] of [["usdc", d.usdc, 0, 9_500_000, 9_500_000], ["xlm", d.xlm, 1, 7_500_000, 7_500_000]] as const) {
  await step(`queue_${n}`, () => call(rec.pool, "queue_set_reserve", [addr(token), reserve(i, c, l)]));
  await step(`set_${n}`, () => call(rec.pool, "set_reserve", [addr(token)]));
}
await step("backstop_deposit", () => call(rec.backstop, "deposit", [addr(me), addr(rec.pool), i128(LP / 2n)]));
await step("pool_on_ice", () => call(rec.pool, "set_status", [u32(3)]));
await step("pool_open", () => call(rec.pool, "update_status", []));

const lend = BigInt(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 0) * U;
const request = (type: number, token: string, amount: bigint) => struct({ request_type: u32(type), address: addr(token), amount: i128(amount) });
if (lend > 0n) {
  const r = await submit(call(rec.pool, "submit", [addr(me), addr(me), addr(me), vec([request(0, d.usdc, lend)])]));
  (rec.lent ??= []).push({ usdc: String(lend / U), tx: r.hash });
  save();
  console.log("lent", String(lend / U), "USDC", r.hash);
}

// ------------------------------------------------------------------ lifetime: paid once, past the services' end date
const KEEP = Date.UTC(2027, 2, 15) / 1000;
if (process.argv.includes("--keep")) {
  const code = (h: string) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(h, "hex") }));
  const inst = (c: string) => new Contract(c).getFootprint();
  const keys: [string, xdr.LedgerKey][] = [
    ...([["pool", rec.pool], ["backstop", rec.backstop], ["factory", rec.factory], ["comet", rec.comet], ["oracle", rec.oracle], ["loan_guard", d.policy_loan_guard]] as const).map(([n, c]): [string, xdr.LedgerKey] => [`${n} instance`, inst(c)]),
    ...([...Object.entries(BLEND), ["oracle", rec.oracle_wasm], ["loan_guard", d.policy_loan_guard_wasm]] as [string, string][]).map(([n, h]): [string, xdr.LedgerKey] => [`${n} code`, code(h)]),
  ];
  const ledgers = Math.ceil((KEEP - Date.now() / 1000) / 5);
  const latest = (await server.getLatestLedger()).sequence;
  for (const [n, k] of keys) {
    const until = (await server.getLedgerEntries(k)).entries[0]?.liveUntilLedgerSeq ?? 0;
    if (until - latest >= ledgers - 17_280) continue;
    const tx0 = new TransactionBuilder(await server.getAccount(me), { fee: "100000", networkPassphrase: PASSPHRASE })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([k]).build()).addOperation(Operation.extendFootprintTtl({ extendTo: ledgers })).setTimeout(120).build();
    const sim = await server.simulateTransaction(tx0);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${n}: ${sim.error.slice(0, 300)}`);
    const xlm = Number(sim.minResourceFee) / 1e7;
    if (xlm > 300) { console.log(`${n}: ${xlm.toFixed(0)} XLM, too dear today, not paid`); continue; }
    const tx = rpc.assembleTransaction(tx0, sim).build();
    tx.sign(kp);
    const r = await server.pollTransaction((await server.sendTransaction(tx)).hash, { attempts: 40 });
    console.log(n.padEnd(20), r.status, `${xlm.toFixed(2)} XLM`);
  }
}

// ------------------------------------------------------------------ check
const read = async (c: string, fn: string, args: xdr.ScVal[] = []) => scValToNative(await simulateRaw(c, fn, args, me));
const cfg = await read(rec.pool, "get_config");
const price = async (t: string) => Number((await read(rec.oracle, "lastprice", [vec([xdr.ScVal.scvSymbol("Stellar"), addr(t)])])).price) / 1e14;
const r = await read(rec.pool, "get_reserve", [addr(d.usdc)]);
console.log({ pool: rec.pool, status: cfg.status, oracle_ok: cfg.oracle === rec.oracle, xlm: await price(d.xlm), usdc: await price(d.usdc), lent: Number(r.data.b_supply) / 1e7, borrowed: Number(r.data.d_supply) / 1e7 });
if (cfg.status > 1) throw new Error("the pool is not open for borrowing");
