#!/usr/bin/env node
// The browser reading eval (docs/develop/evals-browser-reading.md):
//
//   node tools/evals/browser-reading/cli.mjs run --out <result.json> [--model m] [--max-input n] [--only <page or question id>] [--reading-limit n]
//   node tools/evals/browser-reading/cli.mjs report <result.json>
//   node tools/evals/browser-reading/cli.mjs compare <before.json> <after.json>
//
// A run needs docker, the browser image of this checkout, and a real model, reached through `omp auth-gateway stdio` on the
// credentials of whoever runs it.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gatewayModel } from "../planning/replay/model.mjs";
import { buildPages } from "./pages.mjs";
import { runEval } from "./run.mjs";
import { compare, report } from "./score.mjs";

const USAGE = "cli.mjs run --out <result.json> [--model m] [--max-input n] [--only <page or question id>] [--reading-limit n] | report <result.json> | compare <before.json> <after.json>";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    model: { type: "string", default: "anthropic/claude-sonnet-5-6" },
    // Input tokens, cached ones too, after which the run asks no model again.
    "max-input": { type: "string", default: "1000000" },
    only: { type: "string" },
    // Characters from which a reading is cut into parts, in place of the guard's own limit: a huge one reads every page whole.
    "reading-limit": { type: "string" },
  },
});
const [command, ...files] = positionals;

const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

if (command === "report" && files.length === 1) {
  process.stdout.write(report(read(files[0])));
} else if (command === "compare" && files.length === 2) {
  process.stdout.write(compare(read(files[0]), read(files[1])));
} else if (command === "run" && files.length === 0 && values.out) {
  const most = Number(values["max-input"]);
  if (!(most > 0 && Number.isFinite(most))) fail(`--max-input is a number of tokens, such as 1000000: not ${values["max-input"]}`);
  const pages = buildPages();
  const questions = Object.values(pages)
    .flatMap((page) => page.questions)
    .filter((question) => !values.only || question.page === values.only || question.id === values.only);
  if (!questions.length) fail(`no page or question is called ${values.only}`);
  const model = gatewayModel({ models: { reader: values.model }, maxInputTokens: most });
  try {
    const run = await runEval({ model, pages, questions, readingLimit: values["reading-limit"], onResult: (r) => console.error(`${r.right ? "right" : "wrong"} ${r.id}: ${r.calls} tool calls, ${r.input} input tokens`) });
    writeFileSync(values.out, `${JSON.stringify(run, null, 2)}\n`);
    process.stdout.write(report(run));
    if (run.stopped) {
      console.error(`the run stopped: ${run.stopped}`);
      process.exitCode = 1;
    }
  } finally {
    model.close();
  }
} else fail(USAGE);
