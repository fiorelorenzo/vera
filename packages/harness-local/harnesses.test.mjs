// What starts omp (LOR-1115, LOR-731): over RPC, behind its permission gate and with the run's own MCP servers and no others (harnesses.mjs, header).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OMP_QUIET_FLAGS, NOT_SIGNED_IN_MESSAGE, ompLaunch, sessionModelRef } from "./harnesses.mjs";
import { mcpFiles } from "./omp-mcp.mjs";
import { APPROVAL_PIN_ENV } from "./omp-gate-extension.mjs";
import { approvalPin } from "./approval-overlay.mjs";

const GATE = "/stage/dispatch-lor-1.omp-gate.mjs";

test("omp is started over RPC in the approval mode it was given, loading the gate and nothing else, and calling nobody it was not asked to", () => {
  const launch = ompLaunch({ ompGate: GATE });
  assert.equal(launch.command, "omp");
  assert.deepEqual(launch.args, ["--mode", "rpc-ui", "--offline", "--no-spotlight", "--no-judge", "--approval-mode", "always-ask", "--trusted-extension", GATE], "no call home beside the run's own (LOR-1113); a run that was given no mode asks for every write and command");
  assert.deepEqual(launch.env, { [APPROVAL_PIN_ENV]: JSON.stringify(approvalPin({ mode: "always-ask", ask: [], allow: [], restrictedFolders: [] })) }, "the run's approval travels to the gate in the environment, by name (LOR-1163)");
});

test("the person's approval mode is omp's own flag, each of the four, and a mode omp does not know is refused, never passed on", () => {
  for (const mode of ["always-ask-cached", "always-ask", "write", "yolo"]) {
    const args = ompLaunch({ ompGate: GATE, approval: { mode, ask: [], allow: [], restrictedFolders: [] } }).args;
    assert.deepEqual(args.slice(args.indexOf("--approval-mode"), args.indexOf("--approval-mode") + 2), ["--approval-mode", mode]);
  }
  assert.throws(() => ompLaunch({ ompGate: GATE, approval: { mode: "reckless", ask: [], allow: [], restrictedFolders: [] } }), /approval mode it does not know/);
});

test("the pin the gate sets above the repository's files carries the person's whole choice, and is what every launch of the run is given (LOR-1163)", () => {
  const approval = { mode: "write", ask: ["git push*"], allow: ["pnpm test*"], restrictedFolders: ["docs/private"] };
  const pin = JSON.parse(ompLaunch({ ompGate: GATE, approval }).env[APPROVAL_PIN_ENV]);
  assert.deepEqual(pin, approvalPin(approval));
  assert.equal(pin["tools.approvalMode"], "write");
  assert.deepEqual(pin["bash.patterns"], [{ match: "git push*", approval: "prompt" }, { match: "pnpm test*", approval: "allow" }]);
  assert.deepEqual(pin["tools.restrictedFolders"], ["docs/private"]);
  assert.deepEqual(pin["tools.approval"], { eval: "deny", browser: "deny", computer: "deny", debug: "deny" });
  assert.equal(pin["bash.allowCompoundCommands"], false);
  assert.deepEqual(pin["bash.allowedEnvVars"], []);
});

test("a plan-mode run starts omp in its plan mode on the model that planned, named by provider and id, never by a role the installation may not have set; any other run does not", () => {
  const plan = ompLaunch({ ompGate: GATE, plan: true, planModel: "anthropic/claude-opus-5-5" });
  assert.deepEqual(plan.args, ["--mode", "rpc-ui", ...OMP_QUIET_FLAGS, "--approval-mode", "always-ask", "--model", "anthropic/claude-opus-5-5", "--plan-yolo", "--plan-yolo-into", "anthropic/claude-opus-5-5", "--trusted-extension", GATE]);
  assert.ok(!plan.args.includes("@default"), "omp fuzzy-matches an unset role's name against model ids (a Vertex id ending in @default ended a run)");
  const other = ompLaunch({ ompGate: GATE, plan: false, planModel: "anthropic/claude-opus-5-5" }).args;
  assert.ok(!other.includes("--plan-yolo") && !other.includes("--model"));
});

test("a plan-mode run with no model to plan with is refused, never started on a guess", () => {
  for (const planModel of [undefined, "", "claude-opus-5-5", "anthropic/", "--plan-yolo-into/x", "a b/c"]) {
    assert.throws(() => ompLaunch({ ompGate: GATE, plan: true, planModel }), /without the model that plans/, String(planModel));
  }
});

test("a session's model is its provider and id, or none when omp started on no model", () => {
  assert.equal(sessionModelRef({ model: { provider: "pool-chatgpt", id: "gpt-6" } }), "pool-chatgpt/gpt-6");
  for (const state of [{}, { model: null }, { model: { provider: "x" } }, null]) assert.equal(sessionModelRef(state), null);
});

test("a launch with no gate is refused: omp never runs ungated", () => {
  assert.throws(() => ompLaunch({}), /permission gate/);
});

test("omp is given the run's overlays as settings layers, in the order they were staged, and nothing of the machine it is started from", () => {
  const launch = ompLaunch({ ompGate: GATE, skills: { ompConfig: "/stage/skills.yml" }, ompAgentConfig: "/stage/memory.yml" });
  assert.deepEqual(launch.args, ["--mode", "rpc-ui", ...OMP_QUIET_FLAGS, "--approval-mode", "always-ask", "--trusted-extension", GATE, "--config", "/stage/skills.yml", "--config", "/stage/memory.yml"]);
  assert.deepEqual(Object.keys(launch.env), [APPROVAL_PIN_ENV], "no account pool file, no agent directory of the machine's: the container has its own and the relay, and nothing but the run's approval is in the environment");
});

test("what a container run staged for omp's agent directory (its models.yml, its mcp.json) is linked there and then omp starts, with the same arguments", () => {
  const launch = ompLaunch({ ompGate: GATE, ompModelsFile: "/stage/d.omp-agent/models.yml", ompMcpFile: "/stage/d.omp-agent/mcp.json", ompAgentConfig: "/stage/memory.yml" });
  assert.equal(launch.command, "sh");
  assert.equal(launch.execTmp, true);
  assert.deepEqual(launch.args.slice(3), ["/stage/d.omp-agent/models.yml", "/stage/d.omp-agent/mcp.json", "--", "--mode", "rpc-ui", ...OMP_QUIET_FLAGS, "--approval-mode", "always-ask", "--trusted-extension", GATE, "--config", "/stage/memory.yml"]);
  assert.match(launch.args[1], /exec omp "\$@"/);
  assert.equal(launch.args[2], "omp-link", "the script's own name; the files it links follow, up to `--`");
  const only = ompLaunch({ ompGate: GATE, ompMcpFile: "/stage/d.omp-agent/mcp.json" });
  assert.deepEqual([only.command, only.args.slice(3, 5)], ["sh", ["/stage/d.omp-agent/mcp.json", "--"]]);
});

test("a person with no account is told where to get one: under Settings", () => {
  assert.match(NOT_SIGNED_IN_MESSAGE, /Settings, Models and accounts/);
});

test("the run's servers are an mcp.json with the secret in no file: a header names an environment variable, and the value is the environment's (LOR-731)", () => {
  const { json, env } = mcpFiles([{ name: "assistant", url: "http://127.0.0.1:8319/worker/lor-1", headers: { Authorization: "Bearer run-token" } }, { name: "memory", url: "http://127.0.0.1:8333/mcp" }]);
  assert.deepEqual(JSON.parse(json), { mcpServers: {
    assistant: { type: "http", url: "http://127.0.0.1:8319/worker/lor-1", headers: { Authorization: "${RUN_MCP_ASSISTANT_AUTHORIZATION}" } },
    memory: { type: "http", url: "http://127.0.0.1:8333/mcp" },
  } });
  assert.ok(!json.includes("run-token"));
  assert.deepEqual(env, { RUN_MCP_ASSISTANT_AUTHORIZATION: "Bearer run-token" });
  assert.deepEqual(JSON.parse(mcpFiles([]).json), { mcpServers: {} });
  assert.deepEqual(Object.keys(mcpFiles([{ name: "my-server.v2", url: "u", headers: { "X-Api-Key": "k" } }]).env), ["RUN_MCP_MY_SERVER_V2_X_API_KEY"], "a variable name is made of capitals, digits and underscores");
});
