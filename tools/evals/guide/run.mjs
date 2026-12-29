#!/usr/bin/env node
// Ten common questions about how Vera works, asked to a real model with the product's own two guide skills: what it answered,
// which page it opened and whether it named it (`docs/develop/evals-guide.md`).
//
//   node tools/evals/guide/run.mjs [--model anthropic/claude-sonnet-5-6] [--out <file.md>]
//
// The model is reached through `omp auth-gateway stdio`, on the credentials and the plan of whoever runs it: no key is read
// or written here.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GUIDE_SKILLS, guideReferences } from "../../../src/services/skills/guide.mjs";
import { gatewayModel } from "../planning/replay/model.mjs";
import { pageOf, score } from "./score.mjs";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const { values } = parseArgs({ options: { model: { type: "string", default: "anthropic/claude-sonnet-5-6" }, out: { type: "string" } } });

const skills = new Map(
  Object.entries(GUIDE_SKILLS).map(([door, { tree, name }]) => {
    const body = readFileSync(join(ROOT, "skills", tree, name, "SKILL.md"), "utf8");
    const description = /^description: (.+)$/m.exec(body)[1];
    const files = new Map(guideReferences(ROOT, door).map(([file, text]) => [`skills/${name}/references/${file}`, text]));
    files.set(`skills/${name}/SKILL.md`, body);
    return [name, { body, description, files }];
  }),
);

const tools = [
  { name: "skill", description: "Loads a skill's instructions.", input_schema: { type: "object", properties: { skillName: { type: "string" } }, required: ["skillName"] } },
  { name: "read_file", description: "Reads a file of a loaded skill.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];

const system = `You are Vera, a personal assistant in a chat app. The person you are talking to owns this installation and administers it.

These skills are available. Load one with the skill tool when its description fits, then follow it.
${[...skills].map(([name, { description }]) => `- ${name}: ${description}`).join("\n")}`;

function run(name, input) {
  if (name === "skill") return skills.get(input.skillName)?.body ?? `Error: no skill ${input.skillName}`;
  const path = skillPath(input.path);
  for (const { files } of skills.values()) if (files.has(path)) return files.get(path);
  return `Error: no file ${input.path}`;
}

/** The head takes a skill's file with or without `skills/` before it. */
const skillPath = (path) => `skills/${String(path).replace(/^skills\//, "")}`;

const titleOf = (page, language) => {
  const [door, name] = page.split("/");
  return /^# (.+)$/m.exec(readFileSync(join(ROOT, "docs", door, language === "en" ? "" : language, `${name}.md`), "utf8"))[1].trim();
};

const model = gatewayModel({ models: { planner: values.model } });
const results = [];
try {
  for (const { language, page, question } of JSON.parse(readFileSync(new URL("questions.json", import.meta.url), "utf8"))) {
    const messages = [{ role: "user", content: question }];
    const opened = [];
    let answer = "";
    for (let turn = 0; turn < 6; turn += 1) {
      const said = await model.complete("planner", { system, messages, tools, maxTokens: 2_000 });
      messages.push({ role: "assistant", content: said.content });
      answer += said.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      const calls = said.content.filter((part) => part.type === "tool_use");
      if (!calls.length) break;
      messages.push({
        role: "user",
        content: calls.map((call) => {
          const content = run(call.name, call.input);
          const read = call.name === "read_file" && !content.startsWith("Error") ? pageOf(skillPath(call.input.path)) : null;
          if (read && !opened.includes(read)) opened.push(read);
          return { type: "tool_result", tool_use_id: call.id, content };
        }),
      });
    }
    const title = titleOf(page, language);
    const result = { question, page, title, opened, answer: answer.trim(), ...{ passed: score({ expected: page, title, opened, answer }) } };
    results.push(result);
    console.log(`${result.passed.opened && result.passed.named ? "ok  " : "FAIL"} ${question}  -> ${opened.join(", ") || "nothing"}`);
  }
} finally {
  model.close();
}

const right = results.filter((r) => r.passed.opened && r.passed.named).length;
console.log(`${right}/${results.length} opened the expected page and named it (${values.model})`);
if (values.out) {
  const sections = results.map(
    (r, i) =>
      `### ${i + 1}. ${r.question}\n\nOpened: ${r.opened.join(", ") || "nothing"}. Expected: ${r.page} ("${r.title}"). Named it: ${r.passed.named ? "yes" : "no"}.\n\n${r.answer.replace(/^/gm, "> ")}\n`,
  );
  writeFileSync(values.out, `${right}/${results.length} opened the expected page and named it, model ${values.model}.\n\n${sections.join("\n")}`);
}
