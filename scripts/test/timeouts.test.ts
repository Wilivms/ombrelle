// Every outside call made by a long-running service has a deadline. A fetch without one, or an RPC client without
// a timeout (the SDK's default is none), can hang a keeper, agent or gateway cycle forever.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..", "..");
const SERVICE_DIRS = ["agent/src", "keeper/src", "shared/src", "gateway/src", "indexer/src", "examples/maker-min"];
const files = SERVICE_DIRS.flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith(".ts")).map((f) => join(d, f)));

/** the text of the call starting at `i` (an opening paren), up to its matching close */
function callText(src: string, i: number): string {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === "(") depth++;
    else if (src[j] === ")" && --depth === 0) return src.slice(i, j + 1);
  }
  return src.slice(i);
}

test("every fetch() in service code carries a deadline (signal)", () => {
  const missing: string[] = [];
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), "utf8");
    for (const m of src.matchAll(/(?<![\w.])fetch\(/g)) {
      const call = callText(src, m.index! + "fetch".length);
      if (!/signal\s*:/.test(call)) missing.push(`${f}:${src.slice(0, m.index).split("\n").length}`);
    }
  }
  assert.deepEqual(missing, [], `fetch without a timeout: ${missing.join(", ")}`);
});

test("every rpc.Server is built with a timeout", () => {
  const missing: string[] = [];
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), "utf8");
    for (const m of src.matchAll(/new rpc\.Server\(/g)) if (!/timeout\s*:/.test(callText(src, m.index! + "new rpc.Server".length))) missing.push(f);
  }
  assert.deepEqual(missing, []);
});
