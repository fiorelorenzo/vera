#!/usr/bin/env node
// The twelve sentences and about thirty more put to a real model, and the sheets judged by code (docs/develop/head/new-chat.md,
// "From one sentence"). Run by hand, never by CI, in a checkout whose dependencies are installed:
//
//   node tools/evals/agent-draft/run.mjs [--model <provider/model>] [--only <case id>]
//
// The model is reached through `omp auth-gateway stdio` on the credentials of whoever runs it: no key is read or written here.
// The prompt, the message and what is kept of the answer are the head's own (`ownAgentDraftRules.js`), so the run judges what
// a person would get. "Too much" is a connector on that the sentence does not ask for, or above what it asks; "too little" one
// it asks for that is off or below. Of the twelve it also asks that the answer can be read, has a name, and that the
// instructions are in the sentence's language, name no service that is off and speak as the person ("my mail", "ask me").
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { gatewayModel } from "../planning/replay/model.mjs";
import { faults } from "./score.mjs";

const require = createRequire(import.meta.url);
const { SYSTEM, requestOf, sheetFrom } = require("../../../apps/librechat/api/server/services/ownAgentDraftRules.js");
const { connectors, cases, review } = JSON.parse(readFileSync(new URL("./sentences.json", import.meta.url), "utf8"));
const { values } = parseArgs({ options: { model: { type: "string", default: "anthropic/claude-sonnet-5-6" }, only: { type: "string" } } });

const model = gatewayModel({ models: { research: values.model } });
const failed = { much: [], little: [], other: [] };
const asked = [...cases, ...review.filter((each) => each.eval !== false)].filter((each) => !values.only || each.id === values.only);
try {
  for (const each of asked) {
    const said = requestOf({ connectors, taken: ["Vera"], sentence: each.sentence });
    const { content } = await model.complete("research", { system: SYSTEM, messages: [{ role: "user", content: said }] });
    const raw = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const prepared = sheetFrom({ raw, sentence: each.sentence, connectors });
    const wrong = faults(each, prepared, connectors);
    const all = Object.values(wrong).flat();
    for (const kind of Object.keys(failed)) if (wrong[kind].length > 0) failed[kind].push(each.id);
    console.log(`${all.length === 0 ? "pass" : "FAIL"} ${each.id}${all.length ? `: ${all.join("; ")}` : ""}`);
    console.log(`     ${JSON.stringify(prepared.sheet)}`);
  }
} finally {
  model.close();
}
const { usd } = model.usage.research ?? { usd: 0 };
console.log(`\n${asked.length} sentences, ${usd.toFixed(4)} USD`);
for (const [kind, title] of [["much", "too much"], ["little", "too little"], ["other", "other"]]) console.log(`${title}: ${failed[kind].length}${failed[kind].length ? ` (${failed[kind].join(", ")})` : ""}`);
process.exitCode = Object.values(failed).some((ids) => ids.length > 0) ? 1 : 0;
