import assert from "node:assert/strict";
import test from "node:test";
import { batcher, inTurn } from "../src/batch.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

test("visitors who arrive together share a transaction, and never two at once", async () => {
  let running = 0;
  const sent: string[][] = [];
  const pay = batcher<string>(
    inTurn(),
    async (ops) => {
      assert.equal(++running, 1);
      sent.push(ops);
      await tick();
      running--;
      return `tx${sent.length}`;
    },
    () => true,
  );
  const hashes = await Promise.all(["a", "b", "c", "d", "e"].map((x) => pay(x)));
  assert.deepEqual(sent.flat(), ["a", "b", "c", "d", "e"]);
  assert.ok(sent.length <= 2);
  assert.equal(new Set(hashes).size, sent.length);
});

test("one refused payment doesn't cost the others theirs", async () => {
  const pay = batcher<string>(inTurn(), async (ops) => (ops.includes("bad") ? Promise.reject(new Error("refused")) : ops.join()), () => true);
  const r = await Promise.allSettled(["a", "bad", "c"].map((x) => pay(x)));
  assert.deepEqual(r.map((x) => x.status), ["fulfilled", "rejected", "fulfilled"]);
});

test("an unknown outcome is never sent again: it could pay twice", async () => {
  let calls = 0;
  const pay = batcher<string>(inTurn(), async () => (calls++, Promise.reject(new Error("timeout"))), () => false);
  const r = await Promise.allSettled(["a", "b", "c"].map((x) => pay(x)));
  assert.ok(r.every((x) => x.status === "rejected"));
  assert.ok(calls <= 2);
});

test("a group that fails doesn't block the next one", async () => {
  const turn = inTurn();
  await turn(async () => Promise.reject(new Error("x"))).catch(() => {});
  assert.equal(await turn(async () => 1), 1);
});
