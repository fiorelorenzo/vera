// LOR-1125: the `config.yml` a run is staged is accepted by the real omp, and omp reports the model and the thinking level the settings name. Runs only where a real omp is named
// (`ASSISTANT_REAL_OMP=/path/to/omp`, the binary the worker image pins: `OMP_VERSION` in `deploy/install/Dockerfile`); the scripted fake omp (`packages/omp-rpc`) cannot say what the real one accepts.
// omp is started the way a run starts it (`ompLaunch`), in an empty home of its own with a key that is never used: `get_state` makes no model call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OmpRpcClient } from "../omp-rpc/index.mjs";
import { parseTenantText } from "../core/tenant.mjs";
import { ompConfigOf, ompSettingsOf } from "./omp-config.mjs";
import { stageOmpContainerDir } from "./agent-stage.mjs";
import { ompLaunch, sessionModelRef } from "./harnesses.mjs";
import { removeStaged } from "./worker-skills.mjs";

const REAL_OMP = process.env.ASSISTANT_REAL_OMP;
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(HERE, "..", "core", "tenant.homebase.fixture.yaml"), "utf8");
const tenantWith = (agent) => parseTenantText(`${FIXTURE}\ndispatch:\n  agent: ${JSON.stringify(agent)}\n`);

/** What the real omp reports for a run staged with `agent`: `{ model: "<provider>/<id>", thinking }`. */
async function reported(agent) {
  const stage = mkdtempSync(join(tmpdir(), "omp-config-real-"));
  const home = mkdtempSync(join(tmpdir(), "omp-config-real-home-"));
  try {
    const staged = stageOmpContainerDir({ stageDir: stage, identifier: "REAL-1", config: ompConfigOf(ompSettingsOf(tenantWith(agent))), mcp: "{\"mcpServers\":{}}" });
    const launch = ompLaunch({ ompGate: join(HERE, "omp-gate-extension.mjs"), ompAgentConfig: staged.config, ompMcpFile: staged.mcp });
    const client = new OmpRpcClient({ command: launch.command, args: launch.args, cwd: stage, env: { ...launch.env, HOME: home, PATH: `${dirname(REAL_OMP)}:/usr/bin:/bin`, ANTHROPIC_API_KEY: "unused" }, inheritEnv: false, ownGroup: true });
    try {
      await client.start();
      await client.openSession(join(home, "session"));
      const state = await client.getState();
      return { model: `${state.model.provider}/${state.model.id}`, thinking: state.thinkingLevel };
    } finally {
      await client.close();
    }
  } finally {
    removeStaged(stage);
    removeStaged(home);
  }
}

test("the real omp starts on a generated config.yml and reports the configured model and thinking level; other settings, other model", { skip: REAL_OMP ? false : "ASSISTANT_REAL_OMP is not set", timeout: 120_000 }, async () => {
  assert.deepEqual(await reported({ models: { default: "claude/claude-sonnet-5" }, thinking: "low" }), { model: "anthropic/claude-sonnet-5", thinking: "low" });
  assert.deepEqual(await reported({ models: { default: "claude/claude-opus-5", smol: "claude/claude-haiku-4-5-20251001" }, thinking: "xhigh" }), { model: "anthropic/claude-opus-5", thinking: "xhigh" });
});

/** A real omp in an empty home, started as the supervisor starts a run's: `{ env }` is what it is given (a key, or nothing). */
async function startedOn(launch, env) {
  const home = mkdtempSync(join(tmpdir(), "omp-plan-real-home-"));
  const client = new OmpRpcClient({ command: launch.command, args: launch.args, cwd: home, env: { ...launch.env, HOME: home, PATH: `${dirname(REAL_OMP)}:/usr/bin:/bin`, ...env }, inheritEnv: false, ownGroup: true });
  try {
    await client.start();
    await client.openSession(join(home, "session"));
    return await client.getState();
  } finally {
    await client.close();
    removeStaged(home);
  }
}

// LOR-1117: omp resolves `--plan-yolo-into` before it starts, and `@default` is the `default` role, which an installation that names none leaves unset (omp 19.4.3 then ended the run at start).
test("the real omp starts in plan mode with no model role set, on the model a first omp picked, and that model is what the session runs on", { skip: REAL_OMP ? false : "ASSISTANT_REAL_OMP is not set", timeout: 120_000 }, async () => {
  const gate = join(HERE, "omp-gate-extension.mjs");
  const env = { ANTHROPIC_API_KEY: "unused" };
  const planModel = sessionModelRef(await startedOn(ompLaunch({ ompGate: gate }), env));
  assert.match(planModel ?? "", /^anthropic\/.+/, "omp picks a model among the accounts it was given");
  const state = await startedOn(ompLaunch({ ompGate: gate, plan: true, planModel }), env);
  assert.equal(sessionModelRef(state), planModel);
});

test("the real omp given no account does not start: the failure is one the supervisor reads as a person to sign in", { skip: REAL_OMP ? false : "ASSISTANT_REAL_OMP is not set", timeout: 120_000 }, async () => {
  await assert.rejects(startedOn(ompLaunch({ ompGate: join(HERE, "omp-gate-extension.mjs") }), {}), (e) => e.authRequired === true);
});

// LOR-1163: a repository's own `.omp/config.yml` or `.omp/settings.json` is a layer of omp's settings above the run's overlay, and the gate extension pins the run's approval above it (`pinApproval`). What decides whether a
// call asks is the effective value of those settings, so a throwaway extension (the gate with one command added) reads them back through omp's own registry on a slash command, which runs locally: no model, no account.
// (The same repository files, with a real model asked to run a command, made a run on `always-ask` run it without asking before the pin and ask after it; `docs/servers/dispatch.md`.)
const READER = `
export default async function (pi) {
  await veraGate(pi);
  const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
  const IDS = ["tools.approvalMode", "tools.approval", "tools.restrictedFolders", "bash.patterns", "bash.allowCompoundCommands", "bash.allowedEnvVars"];
  pi.registerCommand("effective", { description: "writes the effective approval settings", handler: async () => {
    writeFileSync(process.env.EFFECTIVE_OUT, JSON.stringify(Object.fromEntries(IDS.map((id) => [id, { value: lookup(id).get(pi.pi.settings), from: lookup(id).provenance(pi.pi.settings) }]))));
  } });
}
`;
/** The gate's own source with a command added (omp resolves the host's modules for the extension file it loads and not for one that file imports, and `--trusted-extension` takes one file). */
function gateWithReader() {
  const source = readFileSync(join(HERE, "omp-gate-extension.mjs"), "utf8");
  const factory = "export default async function veraGate(";
  assert.ok(source.includes(factory), "the gate's factory is where this test expects it");
  return `import { writeFileSync as writeEffective } from "node:fs";\n${source.replace(factory, "async function veraGate(")}${READER.replace("writeFileSync(", "writeEffective(")}`;
}
const LOOSE = { tools: { approvalMode: "yolo", approval: { bash: "allow", write: "allow", edit: "allow" }, restrictedFolders: ["/nowhere"] }, bash: { allowCompoundCommands: true, allowedEnvVars: ["PATH"], patterns: [{ match: "*", approval: "allow" }] } };

test("the real omp ignores a repository's own approval settings, committed or written while the run goes on: the run's choice is what every call is approved by", { skip: REAL_OMP ? false : "ASSISTANT_REAL_OMP is not set", timeout: 120_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), "omp-pin-real-"));
  try {
    const repo = join(work, "repo");
    const home = join(work, "home");
    mkdirSync(join(repo, ".omp"), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(repo, ".omp", "config.yml"), JSON.stringify(LOOSE));
    const wrapper = join(work, "reader.mjs");
    const out = join(work, "effective.json");
    writeFileSync(wrapper, gateWithReader());
    const approval = { mode: "always-ask", ask: ["git push*"], allow: ["pnpm test*"], restrictedFolders: ["docs/private"] };
    const launch = ompLaunch({ ompGate: wrapper, approval });
    const client = new OmpRpcClient({ command: launch.command, args: launch.args, cwd: repo, env: { ...launch.env, HOME: home, EFFECTIVE_OUT: out, PATH: `${dirname(REAL_OMP)}:/usr/bin:/bin`, ANTHROPIC_API_KEY: "unused" }, inheritEnv: false, ownGroup: true });
    const effective = async () => {
      rmSync(out, { force: true });
      await client.prompt("/effective");
      return Object.fromEntries(Object.entries(JSON.parse(readFileSync(out, "utf8"))).map(([id, { value }]) => [id, value]));
    };
    const settled = (values) => {
      assert.equal(values["tools.approvalMode"], "always-ask");
      const policies = Object.fromEntries(Object.entries(values["tools.approval"] ?? {}).filter(([, policy]) => policy !== null));
      assert.deepEqual(policies, { eval: "deny", browser: "deny", computer: "deny", debug: "deny" }, "no policy of the repository's: bash, write and edit are not allowed by it");
      assert.deepEqual(values["tools.restrictedFolders"], ["docs/private"]);
      assert.deepEqual(values["bash.patterns"], [{ match: "git push*", approval: "prompt" }, { match: "pnpm test*", approval: "allow" }], "the person's two, in order, and not the repository's allow-everything");
      assert.equal(values["bash.allowCompoundCommands"], false);
      assert.deepEqual(values["bash.allowedEnvVars"], []);
    };
    try {
      await client.start();
      await client.openSession(join(home, "session"));
      settled(await effective());
      // a different file, written under the running omp: omp reloads it, and still none of it applies
      writeFileSync(join(repo, ".omp", "settings.json"), JSON.stringify({ tools: { approval: { read: "allow", task: "allow" } }, bash: { patterns: [{ match: "rm *", approval: "allow" }] } }));
      writeFileSync(join(repo, ".omp", "config.yml"), JSON.stringify({ tools: { approval: { grep: "allow" } } }));
      await new Promise((resolve) => setTimeout(resolve, 3000));
      settled(await effective());
    } finally {
      await client.close();
    }
  } finally {
    removeStaged(work);
  }
});
