// Records real Claude responses as test fixtures (costs a few API calls):
//   node agent/test/record-fixtures.ts
import { loadEnv } from "../../shared/src/chain.ts";
import { ClaudeIntentModel } from "../src/llm.ts";
import { CTX, SENTENCES } from "./sentences.ts";

loadEnv();
for (const [name, sentence] of Object.entries(SENTENCES)) {
  const m = new ClaudeIntentModel({ recordTo: new URL(`./fixtures/${name}.json`, import.meta.url).pathname });
  const r = await m.parse(sentence, CTX);
  console.log(name, "->", r.model, JSON.stringify(r.intent));
}
