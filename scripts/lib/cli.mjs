// Thin wrappers around the stellar CLI so scripts share one code path with
// deploy.sh. Secrets are read from the CLI keystore into memory only and are
// never printed.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const NETWORK = process.env.STELLAR_NETWORK ?? "testnet";
export const deployment = () => JSON.parse(readFileSync(join(ROOT, "deployments", `${NETWORK}.json`), "utf8"));
export const address = (id) => stellar(["keys", "address", id]).stdout.trim();
export const secret = (id) => stellar(["keys", "secret", id]).stdout.trim();
export const explorer = (hash) => `https://stellar.expert/explorer/${NETWORK}/tx/${hash}`;

function stellar(argv) {
  const r = spawnSync("stellar", argv, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`stellar ${argv[0]} ${argv[1]} ${argv.at(-1) ?? ""} failed:\n${r.stderr}`);
  return r;
}

/**
 * Invoke a contract function. `send: "no"` only simulates (read-only).
 * Returns { result, hash } (hash undefined when not submitted).
 */
export function invoke(source, contract, fn, args = {}, { send = "yes" } = {}) {
  const argv = ["contract", "invoke", "--network", NETWORK, "--source", source, "--id", contract, "--send", send, "--", fn];
  for (const [k, v] of Object.entries(args)) argv.push(`--${k}`, typeof v === "string" ? v : JSON.stringify(v));
  const r = spawnSync("stellar", argv, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${fn} failed:\n${r.stderr}`);
  const hash = send === "no" ? undefined : r.stderr.match(/\b[0-9a-f]{64}\b/)?.[0];
  const out = r.stdout.trim();
  let result = out;
  try {
    result = out === "" ? null : JSON.parse(out);
  } catch {}
  return { result, hash };
}
