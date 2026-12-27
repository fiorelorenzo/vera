#!/usr/bin/env node
// `node tools/evals/run-det.mjs [--scenario <id>] [--base <image>] [--api-port <n>] [--keep]`:
// boots the throwaway stack with the model and MCP doubles
// (`tools/det-stack.mjs`), runs every deterministic scenario against it
// (`det.mjs`), tears the stack down, then boots a second one with plans and a key for five invented people
// and runs the payer scenarios on it (`payers/run.mjs`; `--scenario payers` for those alone). It exits 0 only when each scenario passed
// or is a named known gap. No gateway, no subscription, no live deployment. `pnpm run eval:det` is the entry.
import { fileURLToPath } from "node:url";
import { runScheduledScenarios } from "./scheduled.mjs";
import { loadDetScenarios, runDetScenario } from "./det.mjs";
import { DET_API_PORT, startDetStack } from "../det-stack.mjs";
import { startPayerStack } from "./payers/stack.mjs";
import { runPayerScenarios } from "./payers/run.mjs";

const USAGE = "usage: node tools/evals/run-det.mjs [--scenario <id>|payers|scheduled] [--base <image>] [--api-port <n>] [--keep]";

export function parseArgs(argv) {
  const flags = { scenario: undefined, base: undefined, apiPort: DET_API_PORT, keep: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--scenario":
        flags.scenario = argv[++i];
        break;
      case "--base":
        flags.base = argv[++i];
        break;
      case "--api-port":
        flags.apiPort = Number(argv[++i]);
        break;
      case "--keep":
        flags.keep = true;
        break;
      default:
        throw new Error(`unknown argument "${argv[i]}"\n${USAGE}`);
    }
  }
  if (!Number.isInteger(flags.apiPort) || flags.apiPort < 1024 || flags.apiPort > 65535) throw new Error(`--api-port must be a port number\n${USAGE}`);
  return flags;
}

const LABEL = { pass: "PASS", fail: "FAIL", gap: "KNOWN GAP", "gap-closed": "GAP CLOSED" };

/** The value of `--scenario` that names the payer scenarios, which run on their own stack. */
const PAYERS = "payers";

/** The value of `--scenario` that names the remembered approval and the scheduled chat, on the scripted stack. */
const SCHEDULED = "scheduled";

async function main(argv) {
  const flags = parseArgs(argv);
  // Fails on a typo before anything is booted.
  const scenarios = [PAYERS, SCHEDULED].includes(flags.scenario) ? [] : loadDetScenarios({ scenarioId: flags.scenario });
  let red = 0;
  if (scenarios.length > 0 || flags.scenario === SCHEDULED) red += await runScripted(flags, scenarios);
  if (flags.scenario === undefined || flags.scenario === PAYERS) red += await runPayers(flags);
  return red === 0 ? 0 : 1;
}

async function runPayers(flags) {
  const stack = await startPayerStack({ base: flags.base, apiPort: flags.apiPort, keep: flags.keep });
  try {
    return await runPayerScenarios(stack);
  } finally {
    stack.stop();
  }
}

async function runScripted(flags, scenarios) {
  const stack = await startDetStack({ base: flags.base, apiPort: flags.apiPort, keep: flags.keep });
  try {
    // `client.mjs` and `transcript.mjs` read these when they load, which is why they are
    // imported only now: the live tier's modules are used as they are, pointed at this head.
    process.env.LIBRECHAT_URL = stack.origin;
    process.env.LIBRECHAT_CREDS = stack.credsFile;
    process.env.VERA_AGENTS_JSON = stack.agentsFile;
    const client = await import("./client.mjs");
    const transcript = await import("./transcript.mjs");

    let red = 0;
    for (const scenario of scenarios) {
      let result;
      try {
        result = await runDetScenario(scenario, { stack, client, transcript });
      } catch (err) {
        result = { scenario, failures: [`runner error: ${err.message ?? err}`], verdict: "fail" };
      }
      console.log(`${LABEL[result.verdict]} ${scenario.id} (${scenario.voice})`);
      if (result.verdict !== "pass") for (const failure of result.failures) console.log(`  - ${failure}`);
      if (result.verdict === "gap") console.log(`  known gap: ${scenario.knownGap}`);
      if (result.verdict === "gap-closed") console.log(`  the expectation now holds: remove "knownGap" from ${scenario.path}`);
      if (result.verdict === "fail" || result.verdict === "gap-closed") red++;
    }
    console.log(`${scenarios.length - red}/${scenarios.length} scenarios as expected`);
    if (flags.scenario === undefined || flags.scenario === SCHEDULED) red += await runScheduledScenarios({ stack, client, transcript });
    return red;
  } finally {
    stack.stop();
  }
}

const isMain = process.argv[1] != null && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err.message ?? String(err));
      process.exitCode = 1;
    });
}
