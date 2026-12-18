// Against a real Postgres server (the engine Aiven runs). Skipped unless
// TEST_DATABASE_URL is set, e.g. a local container:
//   docker run -d --name ombrelle-pg -e POSTGRES_PASSWORD=localdev -e POSTGRES_DB=ombrelle -p 55432:5432 postgres:16-alpine
//   TEST_DATABASE_URL=postgres://postgres:localdev@localhost:55432/ombrelle node --test scripts/test/pg-integration.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectPg, Kv, migrate } from "../../shared/src/db.ts";
import { holdLease } from "../../shared/src/lease.ts";
import { PgStore } from "../../indexer/src/store.ts";
import { PgBackend, Store } from "../../agent/src/store.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const skip = URL_ ? false : "TEST_DATABASE_URL not set";
const uniq = () => `t_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;

test("lease: a second holder waits until the first is gone", { skip }, async () => {
  const name = uniq();
  const events: string[] = [];
  const a = await holdLease(URL_!, name, (e) => events.push(`a:${e}`), { onLost: () => events.push("a:lost-handler") });
  let bGot = false;
  const bP = holdLease(URL_!, name, (e) => events.push(`b:${e}`), { retryMs: 200, onLost: () => {} }).then((c) => ((bGot = true), c));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(bGot, false, "b must not get the lease while a holds it");
  assert.ok(events.includes("b:lease_busy"));
  await a.end(); // a goes away (container stopped)
  const b = await bP;
  assert.equal(bGot, true);
  assert.ok(events.includes("a:lease_lost"));
  await b.end();
});

test("migrations: concurrent starts apply each step once", { skip }, async () => {
  const schema = uniq();
  const dbs = await Promise.all([1, 2, 3].map(() => connectPg(URL_!, { schema })));
  const steps = [{ name: "001", sql: "CREATE TABLE x (id INT PRIMARY KEY)" }, { name: "002", sql: "INSERT INTO x VALUES (1)" }];
  const applied = await Promise.all(dbs.map((db) => migrate(db, "itest", steps)));
  assert.deepEqual(applied.flat().sort(), ["001", "002"], "each step exactly once across the three starters");
  assert.deepEqual(await dbs[0].query("SELECT id FROM x"), [{ id: 1 }]);
  await dbs[0].exec(`DROP SCHEMA ${schema} CASCADE`);
  await Promise.all(dbs.map((d) => d.close()));
});

test("indexer PgStore + kv + agent backend on a real server", { skip }, async () => {
  const schema = uniq();
  const db = await connectPg(URL_!, { schema });
  const store = await PgStore.open(db);
  await store.setMeta({ market: "CM", oracle_guard: "CG", cursor: "0000000001-1", last_ledger: 9 });
  assert.equal((await store.meta())?.cursor, "0000000001-1");
  const counts = await store.counts();
  assert.equal(counts.events, 0);
  const kv = await Kv.open(db, "itest");
  await kv.set("doc", { a: 1n, b: [1, 2] });
  assert.deepEqual(await kv.get("doc"), { a: "1", b: [1, 2] });
  const agent = await Store.open(await PgBackend.open(db));
  agent.log({ ts: 1, policy: "p", kind: "skip", reason: "r" });
  await agent.flush();
  assert.equal((await Store.open(await PgBackend.open(db))).decisions("p").length, 1);
  await db.exec(`DROP SCHEMA ${schema} CASCADE`);
  await db.close();
});
