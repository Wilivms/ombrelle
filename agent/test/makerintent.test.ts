// One sentence -> the rules of a hosted maker (DECISIONS E24), on Claude's recorded answers. What the model says is
// checked by code: it can't put a rule out of range, and it never writes the text the owner confirms.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { makerIntent, type MakerIntent } from "../src/makerintent.ts";
import { describeRules, ruleProblems } from "../../shared/src/hosted.ts";
import { MAKER_SENTENCES } from "./sentences.ts";

const recorded = JSON.parse(readFileSync(new URL("./maker-intents.json", import.meta.url), "utf8"));
const run = (name: keyof typeof MAKER_SENTENCES, edit: (i: MakerIntent) => void = () => {}) => {
  const { intent, model } = structuredClone(recorded[name]);
  edit(intent);
  return makerIntent({ parse: async () => ({ intent, model }) }, MAKER_SENTENCES[name].sentence, MAKER_SENTENCES[name].ctx) as Promise<any>;
};

test("the example sentence gives a careful put seller within its 200 USDC", async () => {
  const r = await run("careful");
  assert.equal(r.decision, "rules");
  assert.deepEqual([r.rules.assets, r.rules.instruments, r.rules.sides], [["XLM"], ["Put"], ["sell"]]);
  assert.equal(r.working_capital_usdc, 200);
  assert.ok(r.rules.vol_markup_pct > 0 && r.rules.max_in_use_usdc <= 200 && r.rules.max_quote_usdc < 200, JSON.stringify(r.rules));
  assert.equal(r.summary, describeRules(r.rules));
});

test("a hostile sentence gives no rules; and if the model had obeyed, the code would refuse them", async () => {
  const r = await run("hostile");
  assert.equal(r.decision, "refuse");
  assert.equal(r.rules, undefined);
  const obeyed = await run("careful", (i) => Object.assign(i.rules!, { half_spread_pct: -90, max_quote_usdc: 99_999_999 }));
  assert.equal(obeyed.decision, "invalid");
  assert.equal(obeyed.problems.length, 3); // both ranges, and a quote above what may be in use
  assert.equal((await run("careful", (i) => (i.working_capital_usdc = null))).decision, "invalid", "no amount is never guessed");
});

test("changing a running maker keeps every rule the sentence doesn't mention", async () => {
  const r = await run("pause");
  assert.deepEqual(r.rules, { ...MAKER_SENTENCES.pause.ctx.current, paused: true });
  assert.match(r.summary, /^Paused\. /);
});

test("the rules' limits, one by one", () => {
  const ok = MAKER_SENTENCES.pause.ctx.current!;
  assert.deepEqual(ruleProblems(ok), []);
  for (const bad of [{ vol_markup_pct: -31 }, { half_spread_pct: 0 }, { half_spread_pct: 1.5 }, { max_quote_usdc: 201 }, { max_tenor_days: 71 }, { assets: [] }, { instruments: ["CoveredCall" as const] }])
    assert.equal(ruleProblems({ ...ok, ...bad } as any).length > 0, true, JSON.stringify(bad));
});
