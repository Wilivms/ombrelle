// Records real Claude answers for the hosted-maker sentences (a few API calls):
//   node --env-file=.env agent/test/record-maker-fixtures.ts
import { writeFileSync } from "node:fs";
import { ClaudeMakerIntentModel } from "../src/makerintent.ts";
import { MAKER_SENTENCES } from "./sentences.ts";

const m = new ClaudeMakerIntentModel();
const out = Object.fromEntries(await Promise.all(Object.entries(MAKER_SENTENCES).map(async ([name, { sentence, ctx }]) => [name, { sentence, ...(await m.parse(sentence, ctx)) }])));
writeFileSync(new URL("./maker-intents.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify(out, null, 1));
