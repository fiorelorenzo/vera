#!/usr/bin/env node
// The planning replay (docs/develop/evals-planning-replay.md). Cases and runs hold what a person said and filed, so they live outside
// the repository: a case is named by its directory, or by `PLAN_REPLAY_CASES` and its name.
//
//   node tools/evals/planning/replay/cli.mjs run <case> --out <run dir> [--model m] [--judge m] [--no-score]
//   node tools/evals/planning/replay/cli.mjs score <case> --out <run dir> [--only cards]
//   node tools/evals/planning/replay/cli.mjs conditions <case>
//   node tools/evals/planning/replay/cli.mjs report <run dir> [<other run dir>]
//
// A real model is reached through `omp auth-gateway stdio`, on the credentials of whoever runs it.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadCase, privateDir } from "./case.mjs";
import { gatewayModel, inputOf, sumUsage } from "./model.mjs";
import { report } from "./report.mjs";
import { runReplay } from "./run.mjs";
import { listConditions, scoreRun } from "./score.mjs";

const USAGE = "cli.mjs run|score <case> --out <run dir> [--model m] [--research m] [--overlap m] [--owner m] [--judge m] [--max-input n] [--max-judge-input n] [--no-score] [--only cards] | conditions <case> | report <run dir> [<run dir>]";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    model: { type: "string" },
    research: { type: "string" },
    overlap: { type: "string" },
    owner: { type: "string" },
    judge: { type: "string" },
    // Input tokens, cached ones too, after which the run (or the score) asks no model again.
    "max-input": { type: "string", default: "2000000" },
    "max-judge-input": { type: "string", default: "800000" },
    "no-score": { type: "boolean", default: false },
    // Score the cards alone: what they found and met, without the checks of claims, doubles and questions.
    only: { type: "string" },
  },
});
const [command, ...rest] = positionals;

const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const caseOf = (name) => {
  const named = process.env.PLAN_REPLAY_CASES ? join(process.env.PLAN_REPLAY_CASES, name) : name;
  return loadCase(existsSync(join(name, "case.json")) ? name : named);
};

const gateway = (models, most) => gatewayModel({ models, maxInputTokens: Number(values[most]) });

if (command === "conditions") {
  if (rest.length !== 1) fail(USAGE);
  const spec = caseOf(rest[0]);
  const model = gateway(values.judge ? { judge: values.judge } : {}, "max-judge-input");
  try {
    const listed = await listConditions(model, spec.filed);
    const file = join(spec.dir, "filed.json");
    const filed = JSON.parse(readFileSync(file, "utf8")).map((card) => ({ ...card, conditions: listed.get(card.key) }));
    writeFileSync(file, `${JSON.stringify(filed, null, 2)}\n`);
    console.log(`${spec.id}: ${filed.reduce((sum, card) => sum + card.conditions.length, 0)} conditions of ${filed.length} cards`);
  } finally {
    model.close();
  }
} else if (command === "report") {
  if (rest.length < 1 || rest.length > 2) fail(USAGE);
  process.stdout.write(report(...rest.map((dir) => resolve(dir))));
} else if (command === "run" || command === "score") {
  if (rest.length !== 1 || !values.out) fail(USAGE);
  for (const name of ["max-input", "max-judge-input"]) if (!(Number(values[name]) > 0 && Number.isFinite(Number(values[name])))) fail(`--${name} is a number of tokens, such as 2000000: not ${values[name]}`);
  let out;
  try {
    out = privateDir(values.out);
  } catch (error) {
    fail(error.message);
  }
  if (values.only && values.only !== "cards") fail(`--only takes cards: not ${values.only}`);
  const spec = caseOf(rest[0]);
  const dir = join(out, spec.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const models = Object.fromEntries(
    Object.entries({ planner: values.model, research: values.research, overlap: values.overlap, owner: values.owner, judge: values.judge }).filter(([, value]) => value),
  );
  const summary = (label, usage) => {
    const total = sumUsage(usage);
    console.log(`${label}: ${total.calls} model calls, ${inputOf(total)} input tokens (${total.cacheRead} cached), ${total.output} output, $${total.usd.toFixed(2)} at list price`);
  };

  if (command === "run") {
    const model = gateway(models, "max-input");
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(transcript, "", { mode: 0o600 });
    const log = (event) => {
      appendFileSync(transcript, `${JSON.stringify(event)}\n`);
      if (event.type === "assistant") {
        const tools = event.content.filter((block) => block.type === "tool_use").map((block) => block.name);
        console.log(`planner: ${inputOf(event.usage)} in, ${event.usage.output} out${tools.length ? `, ${tools.join(" ")}` : ""}`);
      }
    };
    try {
      const run = await runReplay({ spec, model, log });
      writeFileSync(join(dir, "run.json"), `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
      console.log(`run: ${run.stopped}${run.error ? ` (${run.error})` : ""}, ${run.plan?.proposal?.cards.length ?? 0} cards proposed, ${run.direct.length} created at once, ${run.questions.length} questions, ${(run.ms / 60_000).toFixed(1)} minutes`);
      if (run.stopped === "error") process.exitCode = 1;
      summary("run", run.usage);
    } finally {
      model.close();
    }
  }
  if (command === "score" || !values["no-score"]) {
    const model = gateway(models, "max-judge-input");
    try {
      const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
      const score = await scoreRun({ spec, run, model, only: values.only });
      writeFileSync(join(dir, "score.json"), `${JSON.stringify(score, null, 2)}\n`, { mode: 0o600 });
      summary("judge", model.usage);
      process.stdout.write(report(out, undefined, ["this run"]));
    } finally {
      model.close();
    }
  }
} else fail(USAGE);
