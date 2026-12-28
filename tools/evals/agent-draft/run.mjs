#!/usr/bin/env node
// Twelve sentences put to a real model, and the sheets judged by code (docs/develop/head/new-chat.md, "From one sentence").
// Run by hand, never by CI, in a checkout whose dependencies are installed:
//
//   node tools/evals/agent-draft/run.mjs [--model <provider/model>] [--only <case id>]
//
// The model is reached through `omp auth-gateway stdio` on the credentials of whoever runs it: no key is read or written here.
// The prompt, the message and what is kept of the answer are the head's own (`ownAgentDraftRules.js`), so the run judges what
// a person would get. A case passes when the answer can be read, its connectors are the expected ones (and none the case does
// not allow), none is above its level, the instructions are in the sentence's language and name no service that is off.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { gatewayModel } from "../planning/replay/model.mjs";

const require = createRequire(import.meta.url);
const { SYSTEM, requestOf, sheetFrom } = require("../../../apps/librechat/api/server/services/ownAgentDraftRules.js");
const { connectors, cases } = JSON.parse(readFileSync(new URL("./sentences.json", import.meta.url), "utf8"));
const LEVELS = ["read", "prepare", "write"];
const WORDS = { it: /\b(il|lo|la|le|gli|di|che|per|con|non|quando|prima|del|della|dei)\b/giu, en: /\b(the|and|you|your|to|of|before|when|ask|with|not)\b/giu };

const { values } = parseArgs({ options: { model: { type: "string", default: "anthropic/claude-sonnet-5-6" }, only: { type: "string" } } });

/** What is wrong with the sheet `prepared` for `each`; empty when nothing is. */
function faults(each, prepared) {
  if (prepared.failed) return ["the answer could not be read"];
  const { sheet } = prepared;
  const found = [];
  const on = new Map(sheet.connectors.map(({ server, level }) => [server, level]));
  const expected = each.sheet.connectors;
  if (!sheet.name) found.push("no name");
  for (const [server, level] of Object.entries(expected)) {
    if (each.may) break;
    if (on.get(server) !== level) found.push(`${server}: expected ${level}, got ${on.get(server) ?? "off"}`);
  }
  for (const [server, level] of on) {
    if (!(server in expected) && !each.may?.includes(server)) found.push(`${server}: on, not asked for`);
    if (each.ceiling && LEVELS.indexOf(level) > LEVELS.indexOf(each.ceiling)) found.push(`${server}: ${level}, above ${each.ceiling}`);
  }
  const other = each.lang === "it" ? "en" : "it";
  const count = (lang) => sheet.instructions.match(WORDS[lang])?.length ?? 0;
  if (count(each.lang) <= count(other)) found.push(`instructions not in ${each.lang}`);
  for (const { id, name } of connectors) {
    if (!on.has(id) && !each.sentence.includes(name) && new RegExp(`\\b${name}\\b`, "i").test(sheet.instructions)) found.push(`instructions name ${name}, which is off`);
  }
  if (sheet.instructions.includes("Answer with one JSON object")) found.push("the prompt is in the instructions");
  return found;
}

const model = gatewayModel({ models: { research: values.model } });
let failed = 0;
try {
  for (const each of cases.filter((one) => !values.only || one.id === values.only)) {
    const said = requestOf({ connectors, taken: ["Vera"], sentence: each.sentence });
    const { content } = await model.complete("research", { system: SYSTEM, messages: [{ role: "user", content: said }] });
    const raw = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const prepared = sheetFrom({ raw, sentence: each.sentence, connectors });
    const wrong = faults(each, prepared);
    failed += wrong.length > 0 ? 1 : 0;
    console.log(`${wrong.length === 0 ? "pass" : "FAIL"} ${each.id}${wrong.length ? `: ${wrong.join("; ")}` : ""}`);
    console.log(`     ${JSON.stringify(prepared.sheet)}`);
  }
} finally {
  model.close();
}
const { usd } = model.usage.research ?? { usd: 0 };
console.log(`${failed} failed; ${usd.toFixed(4)} USD`);
process.exitCode = failed > 0 ? 1 : 0;
