#!/usr/bin/env node
// A scriptable fake omp for tests (omp-rpc's own, and harness-local's supervisor's). It speaks omp's RPC wire format (`omp --mode rpc`, protocol v2: the `ready` frame,
// `negotiate_protocol`, `open_session`, `set_event_filter`, `prompt` with its `prompt_result`, `extension_ui_request` dialogs, `rpc_chunk` frames) on stdio, with frames shaped as
// `packages/coding-agent/src/modes/rpc/rpc-types.ts` and `docs/rpc.md` of omp 19.4.1 shape them, and does exactly what `FAKE_AGENT` (JSON) says, so a test drives a whole run without a model:
//
//   {
//     "authRequired": false,       // `prompt` fails the way omp fails without a login ("No model selected ... /login")
//     "hang": false,               // no `ready` frame, ever
//     "loseSession": false,        // `open_session` never finds the earlier session (a container that went away took it)
//     "bigState": false,           // `get_state` answers with a frame over 1 MiB, sent as `rpc_chunk` frames once v2 is negotiated
//     "status": "completed",       // the `prompt_result` status of an uncancelled turn; "error" adds `error: { message }` from "errorMessage"
//     "cost": 0.0123,              // `get_session_stats` cost
//     "tokens": { input: 100 },    // `get_session_stats` token counts, over { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }
//     "model": "fake-1",           // the model `get_state` reports (provider "fake"); null: omp started no session model (no account to spend), and `get_state` has none
//     "scripts": [ [ step, ... ], [ step, ... ] ],   // one script per process start (index = start count)
//     "stateFile": "/tmp/x.json",  // counts starts across processes
//     "idle": false,               // `get_state` says the agent is not streaming, whatever it is doing (a note then goes in as a `follow_up`)
//     "refuseSteer": false,        // `steer` and `follow_up` fail ("the agent cannot take it")
//     "logFile": "/tmp/log",
//     "sessionRoot": "/x"          // where the container root is: a session directory is made under it (a test whose omp is no container)
//   }
//
// Steps of a prompt turn, in order:
//   { "msg": "text" }                     a text_delta of the assistant message
//   { "thought": "text" }                 a thinking_delta
//   { "tool": { id, name, input, output?, fail? } }              tool_execution_start, then tool_execution_end (`name` defaults to bash)
//   { "toolStart": { id, name, input } }   a tool_execution_start that never ends (for a `die` after it)
//   { "gate": { id, tool, input, parent?, plan? } }              the permission gate extension's question (`extension_ui_request` input, `vera-permission {json}`); the answer comes back
//                                         as a message "permission:<answer>". `plan` is the plan text the extension read of the plan file for a `propose` call (`{ title, text }`)
//   { "call": { id, name, input, tier?, output? } }  a tool call as omp runs it with its guard hook and its own approval (LOR-1120): the hook's question (as `gate`) when the process was started
//                                         with `--trusted-extension`, then omp's approval resolved by `--approval-mode` and the `--config` overlays the way `resolveApproval` of omp 19.4.1 does
//                                         (`tools.approval` deny, `bash.patterns` deny / prompt / allow, the mode's tier, `tools.restrictedFolders`), and, where it asks, omp's prompt as a `select`
//                                         dialog worded as omp words it (`Allow tool: <name>`, `Reason: ...`, `Command: ...`; `Approve`, `Approve <name> for this session`, `Deny`). The call then
//                                         runs (a tool_execution_start and end with `output`) or is blocked; the outcome comes back as a message "call:<id>:ran" or "call:<id>:blocked: <why>". `tier` is
//                                         read, write or exec (default by tool name, as omp declares them)
//   { "dialog": { method, title, ..., cancelAfterMs? } }  any other dialog (`form` with its `html`, `select`, `confirm`, `input`, ...); the answer comes back as a message "dialog:<json>". `cancelAfterMs`: omp withdraws
//                                         the dialog (`extension_ui_request` `cancel` with its `targetId`) after that long, as it does when its own timeout or the call's abort comes first;
//                                         `dieAfterMs`: the process exits after that long with the dialog open
//   { "together": [ { method, ... }, ... ] }   several dialogs put at once (a main agent's form and a sub-agent's call asked through the same UI); each answer comes back as a message "dialog:<json>"
//   { "subagent": { id, status, ... } }   a sub-agent frame, sent when the host subscribed (`set_subagent_subscription`): `status` "started" is `subagent_lifecycle` (and the sub-agent is running from then on),
//                                         "progress" is `subagent_progress` (`agent`, `description`, `task`, `tool`, `intent`, `toolCount`, `tokens`, `cost`, `durationMs`), "completed" / "failed" / "aborted" is the
//                                         terminal `subagent_lifecycle` (`result` is the text `get_subagent_messages` then returns as the sub-agent's last message)
//   { "awaitSubagentCancel": "<id>" }     block until `cancel_subagent` stopped that sub-agent (at most 10 s)
//   { "awaitSubagentSteer": "<id>" }      block until `steer_subagent` reached that sub-agent (at most 10 s)
//   { "awaitSteer": true }                block until a `steer` or a `follow_up` arrives (at most 10 s)
//   { "usage": { used, size, cost } }     what `get_session_stats` reports from now on, and a turn_end
//   { "plan": [ { content, status } ] }   a todo_reminder
//   { "notice": "text" }
//   { "sleep": ms }
//   { "die": 1 }                          exit the process with that code, mid-turn
//   { "waitAbort": true }                 block until `abort` arrives
//   { "exec": "<shell command>" }         really runs it with `sh -c` in the process's cwd and environment; a bash tool call carries its exit code and the last 2000 characters of its
//                                         output (stdout then stderr). Never fails the turn: a command that exits non-zero is a failed tool call, and the next step runs all the same
//   { "mcp": { server, name, arguments } } really calls a tool of one of the MCP servers in the `mcp.json` of omp's agent directory (`$PI_CODING_AGENT_DIR` or `$HOME/.omp/agent`), the way omp
//                                         does: its `${VAR}` placeholders expanded from the environment, over streamable HTTP as a model's client does (initialize, then tools/call). The call is
//                                         `mcp__<server>_<name>`; the tool's text, `isError` as a failed tool call
//   { "recall": "<query>" }               a recall on omp's own memory backend: reads the `hindsight` block (`apiUrl`, `apiToken`, `bankId`) of the `--config` files omp was started with and asks the
//                                         gate it names, as that backend does (`POST <apiUrl>/v1/default/banks/<bank>/memories/recall`, the run's token as the bearer). The call is `recall`; the answer's status and
//                                         text, a status of 400 or more as a failed tool call; a run with no memory configured fails it
// The turn ends with `prompt_result` (`completed`, or `aborted` after an `abort`). Session statistics are { input: 10, output: 5, total: 15 } unless a script says otherwise.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const cfg = JSON.parse(process.env.FAKE_AGENT ?? "{}");
const argsAfter = (flag) => process.argv.flatMap((arg, i, all) => (all[i - 1] === flag ? [arg] : []));
let start = 0;
if (cfg.stateFile) {
  start = existsSync(cfg.stateFile) ? Number(readFileSync(cfg.stateFile, "utf8")) : 0;
  writeFileSync(cfg.stateFile, String(start + 1));
}
const script = (cfg.scripts ?? [[{ msg: "done" }]])[Math.min(start, (cfg.scripts ?? [[]]).length - 1)];
const log = (line) => { if (cfg.logFile) appendFileSync(cfg.logFile, `${line}\n`); };

const sendRaw = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let v2 = false;
/** A frame as omp writes it: whole, or as `rpc_chunk`s when it is over 1 MiB and v2 is negotiated. */
function send(frame) {
  const json = JSON.stringify(frame);
  const bytes = Buffer.from(json);
  if (!v2 || bytes.length + 1 <= 1024 * 1024) return process.stdout.write(`${json}\n`);
  const size = 256 * 1024;
  const count = Math.ceil(bytes.length / size);
  for (let index = 0; index < count; index++) sendRaw({ type: "rpc_chunk", chunkId: "rpc-1", index, count, byteLength: bytes.length, data: bytes.subarray(index * size, (index + 1) * size).toString("base64") });
}
let filter = null;
/** A session event, only when the host asked for it (`set_event_filter`). */
const event = (frame) => { if (!filter || filter.includes(frame.type)) send(frame); };
const respond = (m, data) => send({ id: m.id, type: "response", command: m.type, success: true, ...(data !== undefined ? { data } : {}) });
const fail = (m, error) => send({ id: m.id, type: "response", command: m.type, success: false, error });

let aborted = false;
let abortWaiter = null;
let turnRunning = false;
/** The host's `set_subagent_subscription` level: frames of sub-agents are written only above "off". */
let subagentLevel = "off";
/** Running sub-agents by id, and the text each ended with (what `get_subagent_messages` answers). */
const subagents = new Map();
const subagentResults = new Map();
/** One-shot waiters released by a command: `cancel:<id>`, `steer:<id>`, `steer`. */
const releases = new Map();
const release = (key) => { releases.get(key)?.(); releases.delete(key); };
const until = (key, ms = 10_000) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); releases.set(key, () => { clearTimeout(timer); resolve(); }); });
const subagentFrame = (frame) => { if (subagentLevel !== "off") send(frame); };
const waiting = new Map();
let nextDialog = 1;
let execCount = 0;
let stats = { tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 15, ...(cfg.tokens ?? {}) }, cost: cfg.cost ?? 0, contextUsage: { tokens: 100, contextWindow: 200000, percent: 0.05 } };

/** `${VAR}` expanded from the environment, as omp does for an MCP config (a missing variable stays literal). */
const expand = (s) => String(s).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name) => process.env[name] ?? all);

/** A recall on the memory backend the run's `--config` files name: `{ isError, text }`. Never rejects. */
async function callRecall(query) {
  const files = process.argv.flatMap((arg, i, all) => (all[i - 1] === "--config" ? [arg] : []));
  const block = files.flatMap((file) => { try { return [readFileSync(file, "utf8")]; } catch { return []; } }).map((text) => text.match(/^hindsight:\n((?:[ \t]+.*\n?)*)/m)?.[1]).find(Boolean);
  const value = (key) => block?.match(new RegExp(`^[ \\t]+${key}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, "m"))?.[1];
  const [apiUrl, apiToken, bankId] = [value("apiUrl"), value("apiToken"), value("bankId")];
  if (!apiUrl || !apiToken || !bankId) return { isError: true, text: "no memory backend was configured for this run" };
  try {
    const res = await fetch(`${apiUrl}/v1/default/banks/${encodeURIComponent(bankId)}/memories/recall`, { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }, body: JSON.stringify({ query, max_tokens: 500 }), signal: AbortSignal.timeout(120_000) });
    return { isError: res.status >= 400, text: `${res.status} ${(await res.text()).slice(0, 500)}` };
  } catch (error) {
    return { isError: true, text: String(error?.message ?? error) };
  }
}

/** One tool call on a server of the agent directory's `mcp.json`, over HTTP: `{ isError, text }`. Never rejects. */
async function callMcp({ server, name, arguments: args }) {
  let target;
  try {
    const file = join(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/", ".omp/agent"), "mcp.json");
    target = JSON.parse(readFileSync(file, "utf8")).mcpServers?.[server];
  } catch { /* no file: no server */ }
  if (!target?.url) return { isError: true, text: `no MCP server named ${server} was mounted` };
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...Object.fromEntries(Object.entries(target.headers ?? {}).map(([k, v]) => [k, expand(v)])) };
  let id = 0;
  let session;
  const rpc = async (method, params, notification = false) => {
    const res = await fetch(expand(target.url), { method: "POST", headers: { ...headers, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++id }), method, params }) });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    if (notification) return null;
    const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
    const body = JSON.parse(line.replace(/^data: /, ""));
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-omp", version: "1" } });
    await rpc("notifications/initialized", {}, true);
    const result = await rpc("tools/call", { name, arguments: args ?? {} });
    return { isError: result.isError === true, text: (result.content ?? []).map((c) => c.text ?? "").join("") };
  } catch (error) {
    return { isError: true, text: String(error?.message ?? error) };
  }
}

/** Runs `command` with `sh -c`; resolves with its exit code (1 when it could not start) and what it wrote, stdout then stderr. Never rejects. */
function execute(command) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn("sh", ["-c", command], { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 1, output: `${stdout}${stderr}${e.message}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, output: `${stdout}${stderr}` }); });
  });
}

if (!cfg.hang) send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864, supportsBashExcludeFromContext: true });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "extension_ui_response") {
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
    return;
  }
  void handle(m);
});
// omp drains what it accepted and exits when stdin closes.
rl.on("close", () => process.exit(0));

async function handle(m) {
  log(`start=${start} ${m.type}`);
  switch (m.type) {
    case "negotiate_protocol":
      v2 = m.protocolVersion === 2;
      return respond(m, { protocolVersion: m.protocolVersion });
    case "set_event_filter":
      filter = m.events;
      return respond(m, { events: m.events, messageUpdates: m.messageUpdates ?? "full" });
    case "open_session": {
      // `sessionRoot`: where the container's own filesystem is, for a test whose omp is a process of the test and not in a container (`/tmp/.omp/...` is then under it, not the machine's).
      const sessionDir = cfg.sessionRoot ? join(cfg.sessionRoot, m.sessionDir) : m.sessionDir;
      mkdirSync(sessionDir, { recursive: true });
      const file = join(sessionDir, "fake-session.json");
      const resumed = !cfg.loseSession && existsSync(file);
      if (!resumed) writeFileSync(file, JSON.stringify({ sessionId: "sess-1" }));
      log(`open_session dir=${m.sessionDir} resumed=${resumed}`);
      return respond(m, { cancelled: false, resumed, sessionId: "sess-1", sessionFile: join(m.sessionDir, "fake-session.jsonl") });
    }
    case "get_state":
      return respond(m, { ...(cfg.model === null ? {} : { model: { provider: "fake", id: cfg.model ?? "fake-1" } }), sessionId: "sess-1", isStreaming: cfg.idle ? false : turnRunning, ...(cfg.bigState ? { filler: "x".repeat(1_300_000) } : {}) });
    case "get_session_stats":
      return respond(m, stats);
    case "abort":
      aborted = true;
      abortWaiter?.();
      return respond(m);
    case "set_subagent_subscription":
      if (!["off", "progress", "events"].includes(m.level)) return fail(m, `Invalid subagent subscription level: ${String(m.level)}`);
      subagentLevel = m.level;
      return respond(m, { level: subagentLevel });
    case "get_subagents":
      return respond(m, { subagents: [...subagents.values()].map((a) => ({ id: a.id, index: a.index, agent: a.agent, agentSource: "bundled", status: "running", lastUpdate: Date.now() })) });
    case "get_subagent_messages": {
      if (!subagentResults.has(m.subagentId) && !subagents.has(m.subagentId)) return fail(m, `Unknown subagent: ${String(m.subagentId)}`);
      const result = subagentResults.get(m.subagentId);
      const messages = result === undefined ? [] : [{ role: "user", content: "task" }, { role: "assistant", content: [{ type: "text", text: result }] }];
      return respond(m, { sessionFile: `/tmp/${m.subagentId}.jsonl`, fromByte: 0, nextByte: 0, reset: false, entries: [], messages });
    }
    case "cancel_subagent": {
      const sub = subagents.get(m.subagentId);
      log(`cancel_subagent id=${m.subagentId} running=${Boolean(sub)}`);
      if (!sub) return respond(m, { cancelled: false });
      subagents.delete(m.subagentId);
      subagentFrame({ type: "subagent_lifecycle", payload: { id: sub.id, index: sub.index, agent: sub.agent, agentSource: "bundled", status: "aborted", parentToolCallId: sub.parent } });
      release(`cancel:${m.subagentId}`);
      return respond(m, { cancelled: true });
    }
    case "steer_subagent": {
      if (!subagents.has(m.subagentId)) return fail(m, `Subagent not running: ${m.subagentId}`);
      log(`steer_subagent id=${m.subagentId} text=${m.message}`);
      release(`steer:${m.subagentId}`);
      return respond(m);
    }
    case "steer":
    case "follow_up":
      log(`${m.type} text=${m.message}`);
      if (cfg.refuseSteer) return fail(m, "the agent cannot take it");
      respond(m);
      text(`${m.type}:${m.message}`);
      return release("steer");
    case "prompt":
      log(`prompt=${String(m.message).slice(0, 60)}`);
      if (cfg.authRequired) return fail(m, "No model selected.\n\nUse /login, set an API key environment variable, or create /x/agent.db\n\nThen use /model to select a model.");
      respond(m, { agentInvoked: true });
      return void runTurn(m);
    default:
      return fail(m, `Unknown command: ${m.type}`);
  }
}

const text = (delta, type = "text_delta") => event({ type: "message_update", messageId: "m1", message: { role: "assistant" }, assistantMessageEvent: { type, contentIndex: 0, delta } });
const toolResult = (output) => ({ content: output ? [{ type: "text", text: output }] : [], details: {} });

/** A dialog the extension would open: resolves with the host's `extension_ui_response`. */
function dialog({ cancelAfterMs, dieAfterMs, ...request }) {
  const id = `ui-${nextDialog++}`;
  const answer = new Promise((resolve) => waiting.set(id, resolve));
  send({ type: "extension_ui_request", id, ...request });
  if (dieAfterMs) setTimeout(() => process.exit(1), dieAfterMs);
  if (cancelAfterMs) setTimeout(() => send({ type: "extension_ui_request", id: `ui-${nextDialog++}`, method: "cancel", targetId: id }), cancelAfterMs);
  return answer;
}


// --- omp's own approval, as far as a scripted tool call needs it (`packages/coding-agent/src/tools/approval.ts` of omp 19.4.1) -------------------------------------------------

const TIER_RANK = { read: 0, write: 1, exec: 2 };
const MODE_MAX_TIER = { "always-ask": "read", "always-ask-cached": "read", write: "write", yolo: "exec" };
const READ_TOOLS = new Set(["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search", "todo", "recall", "think"]);
const WRITE_TOOLS = new Set(["edit", "write", "ast_edit", "delete", "move"]);
const tierOf = (name) => (READ_TOOLS.has(name) ? "read" : WRITE_TOOLS.has(name) || name.startsWith("mcp__") ? "write" : "exec");

const approvalMode = argsAfter("--approval-mode")[0] ?? "yolo";
const overlayText = argsAfter("--config").flatMap((file) => { try { return [readFileSync(file, "utf8")]; } catch { return []; } }).join("\n");
/** A JSON value written inside the YAML of an overlay (`approval-overlay.mjs`): `key: <json>` on a line of its own. */
const overlayValue = (key, fallback) => { const m = overlayText.match(new RegExp(`^[ \\t]+${key}: (.+)$`, "m")); try { return m ? JSON.parse(m[1]) : fallback; } catch { return fallback; } };
const userPolicies = overlayValue("approval", {});
const restrictedFolders = overlayValue("restrictedFolders", []);
const bashRules = overlayValue("patterns", []);
const sessionApproved = new Set();
const grantedFolders = new Set();

const globMatches = (pattern, text) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(text.trim().replace(/\s+/g, " "));
const segmentsOf = (command) => command.split(/&&|\|\||;|\||\n/).map((part) => part.trim()).filter(Boolean);

/** omp's decision for one call: `{ policy: allow | deny | prompt, reason?, source }`, in omp's own order. */
function resolveApproval(name, input, tier) {
  if (userPolicies[name] === "deny") return { policy: "deny", reason: `Tool "${name}" is blocked by user policy.`, source: "user" };
  let toolPolicy = null;
  if (name === "bash" && typeof input.command === "string") {
    const command = input.command;
    const simple = segmentsOf(command).length === 1;
    for (const rule of bashRules) {
      if (rule.approval === "allow") {
        if (simple && globMatches(rule.match, command)) { toolPolicy = { policy: "allow", source: "tool" }; break; }
      } else if (globMatches(rule.match, command) || segmentsOf(command).some((segment) => globMatches(rule.match, segment))) {
        toolPolicy = rule.approval === "deny" ? { policy: "deny", reason: `Blocked by bash pattern: ${rule.match}`, source: "tool" } : { policy: "prompt", reason: `Prompt required by bash pattern: ${rule.match}`, source: "tool" };
        break;
      }
    }
    if (toolPolicy?.policy === "deny") return toolPolicy;
  }
  let resolved;
  if (toolPolicy) resolved = toolPolicy;
  else if (userPolicies[name] === "allow" || userPolicies[name] === "prompt") resolved = { policy: userPolicies[name], source: "user" };
  else if (approvalMode === "always-ask-cached" && typeof input.path === "string") {
    resolved = grantedFolders.has(dirname(resolve(process.cwd(), input.path))) ? { policy: "allow", source: "mode" } : { policy: "prompt", source: "mode", cached: true, reason: "target not yet approved" };
  } else resolved = TIER_RANK[tier] <= TIER_RANK[MODE_MAX_TIER[approvalMode] ?? "read"] || approvalMode === "yolo" ? { policy: "allow", source: "mode" } : { policy: "prompt", source: "mode" };
  // A restricted folder outranks every mode, policy and grant: the folder and what is below it, the directory the call runs in when it names no path.
  const subject = resolve(process.cwd(), typeof input.path === "string" ? input.path : typeof input.cwd === "string" ? input.cwd : ".");
  for (const folder of restrictedFolders) {
    const root = resolve(process.cwd(), folder.replace(/^~(?=\/|$)/, process.env.HOME ?? "/"));
    if (subject === root || subject.startsWith(`${root}/`)) return { policy: "prompt", reason: `Restricted folder: ${root}`, source: "restriction" };
  }
  return resolved;
}

/** omp's prompt for a call, as `requestApproval` words it for a host with no approval dialog (RPC): the whole text, and the choices. */
function promptFor(name, input, resolved) {
  const lines = [`Allow tool: ${name}`];
  if (name.startsWith("mcp__")) lines.push("Origin: MCP server tool");
  if (resolved.reason) lines.push(`Reason: ${resolved.reason}`);
  if (name === "bash") lines.push(`Command: ${input.command ?? ""}`);
  else if (READ_TOOLS.has(name) && !resolved.cached) { /* omp's read shows no target: only the tool and why it asks */ }
  else if (resolved.cached) lines.push(`Folder: ${dirname(resolve(process.cwd(), input.path))} \u2014 1 entry (0 folders, 1 file)`);
  else if (Object.keys(input).length > 0) lines.push(`Arguments:\n${JSON.stringify(input, null, 2)}`);
  const grants = resolved.cached ? [{ scope: "folder", label: `Approve Directory: ${dirname(resolve(process.cwd(), input.path))}`, alwaysLabel: `Always Approve Directory: ${dirname(resolve(process.cwd(), input.path))}` }, { scope: "target", label: "Approve File", alwaysLabel: "Always Approve File" }] : [];
  const session = resolved.source === "mode" && !resolved.cached ? `Approve ${name} for this session` : undefined;
  const once = grants.length > 0 ? "Approve Once" : "Approve";
  return { title: lines.join("\n"), options: [...grants.map((g) => g.label), ...grants.map((g) => g.alwaysLabel), once, ...(session ? [session] : []), "Deny"], once, session, grants };
}

/** One scripted tool call: the guard hook, omp's approval, then the run or the block. Resolves with the outcome the model reads. */
async function runCall({ id, name = "bash", input = {}, tier = tierOf(name), output = "" }) {
  event({ type: "tool_execution_start", toolCallId: id, toolName: name, args: input });
  const finish = (outcome, text) => {
    event({ type: "tool_execution_end", toolCallId: id, toolName: name, result: toolResult(text), isError: outcome !== "ran" });
    return outcome === "ran" ? "ran" : `blocked: ${text}`;
  };
  if (process.argv.includes("--trusted-extension")) {
    const payload = { v: 1, toolCallId: id, tool: name, input, cwd: process.cwd(), agent: { kind: "main", id: "main", name: "main" } };
    const reply = await dialog({ method: "input", title: `vera-permission ${JSON.stringify(payload)}` });
    if (reply.cancelled || reply.value !== "allow") return finish("blocked", String(reply.value ?? "refused").replace(/^deny:\s*/, "") || "refused by the run's guards");
  }
  const resolved = resolveApproval(name, input, tier);
  if (resolved.policy === "deny") return finish("blocked", resolved.reason);
  if (resolved.policy === "prompt" && !sessionApproved.has(`${name}\0${tier}`)) {
    const prompt = promptFor(name, input, resolved);
    const reply = await dialog({ method: "select", title: prompt.title, options: prompt.options });
    const chosen = reply.cancelled ? undefined : reply.value;
    const grant = prompt.grants.find((g) => g.label === chosen || g.alwaysLabel === chosen);
    if (chosen === prompt.once) { /* this call only */ }
    else if (prompt.session && chosen === prompt.session) sessionApproved.add(`${name}\0${tier}`);
    else if (grant) { if (grant.scope === "folder") grantedFolders.add(dirname(resolve(process.cwd(), input.path))); }
    else return finish("blocked", `Tool call denied by user: ${name}`);
  }
  return finish("ran", output);
}

/** A step `subagent`: one frame, and the registry the commands read. */
function subagentStep(a) {
  const index = a.index ?? subagents.get(a.id)?.index ?? subagents.size + subagentResults.size;
  const agent = a.agent ?? subagents.get(a.id)?.agent ?? "task";
  const parent = a.parent ?? subagents.get(a.id)?.parent;
  if (a.status === "started") {
    subagents.set(a.id, { id: a.id, index, agent, parent });
    return subagentFrame({ type: "subagent_lifecycle", payload: { id: a.id, index, agent, agentSource: "bundled", ...(a.description ? { description: a.description } : {}), status: "started", ...(parent ? { parentToolCallId: parent } : {}) } });
  }
  if (a.status === "progress") {
    const progress = { index, id: a.id, agent, agentSource: "bundled", status: "running", task: a.task ?? "", ...(a.description ? { description: a.description } : {}), ...(a.intent ? { lastIntent: a.intent } : {}), ...(a.tool ? { currentTool: a.tool, currentToolArgs: a.toolArgs ?? "" } : {}), recentTools: [], recentOutput: a.output ?? [], toolCount: a.toolCount ?? 0, requests: 1, tokens: a.tokens ?? 0, cost: a.cost ?? 0, durationMs: a.durationMs ?? 0 };
    return subagentFrame({ type: "subagent_progress", payload: { index, agent, agentSource: "bundled", task: a.task ?? "", ...(parent ? { parentToolCallId: parent } : {}), progress } });
  }
  subagents.delete(a.id);
  if (a.result !== undefined) subagentResults.set(a.id, a.result);
  else subagentResults.set(a.id, "");
  return subagentFrame({ type: "subagent_lifecycle", payload: { id: a.id, index, agent, agentSource: "bundled", status: a.status, ...(parent ? { parentToolCallId: parent } : {}) } });
}

async function runTurn(m) {
  turnRunning = true;
  for (const step of script) {
    if (aborted) break;
    if (step.msg !== undefined) text(step.msg);
    if (step.thought !== undefined) text(step.thought, "thinking_delta");
    if (step.notice !== undefined) event({ type: "notice", level: "info", message: step.notice });
    if (step.plan) event({ type: "todo_reminder", todos: step.plan, attempt: 1, maxAttempts: 3 });
    if (step.usage) {
      stats = { ...stats, cost: step.usage.cost ?? stats.cost, contextUsage: { tokens: step.usage.used, contextWindow: step.usage.size, percent: 0 } };
      event({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
    }
    if (step.tool) {
      const t = step.tool;
      const name = t.name ?? "bash";
      event({ type: "tool_execution_start", toolCallId: t.id, toolName: name, args: t.input ?? {} });
      event({ type: "tool_execution_end", toolCallId: t.id, toolName: name, result: toolResult(t.output), isError: Boolean(t.fail) });
    }
    if (step.toolStart) event({ type: "tool_execution_start", toolCallId: step.toolStart.id, toolName: step.toolStart.name ?? "bash", args: step.toolStart.input ?? {} });
    if (step.exec !== undefined) {
      const id = `exec-${++execCount}`;
      event({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: step.exec } });
      const done = await execute(step.exec);
      event({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: toolResult(`exit ${done.code}\n${done.output.trim().slice(-2000)}`), isError: done.code !== 0 });
    }
    if (step.mcp) {
      const id = `mcp-${++execCount}`;
      const name = `mcp__${step.mcp.server}_${step.mcp.name}`;
      event({ type: "tool_execution_start", toolCallId: id, toolName: name, args: step.mcp.arguments ?? {} });
      const done = await callMcp(step.mcp);
      event({ type: "tool_execution_end", toolCallId: id, toolName: name, result: toolResult(done.text.slice(-2000)), isError: done.isError });
    }
    if (step.recall !== undefined) {
      const id = `recall-${++execCount}`;
      event({ type: "tool_execution_start", toolCallId: id, toolName: "recall", args: { query: step.recall } });
      const done = await callRecall(step.recall);
      event({ type: "tool_execution_end", toolCallId: id, toolName: "recall", result: toolResult(done.text), isError: done.isError });
    }
    if (step.gate) {
      const g = step.gate;
      const payload = { v: 1, toolCallId: g.id, ...(g.parent ? { parentToolCallId: g.parent } : {}), tool: g.tool, input: g.input ?? {}, ...(g.plan ? { plan: g.plan } : {}), cwd: process.cwd(), agent: { kind: g.agent ?? "main", id: "main", name: "main" } };
      const reply = await dialog({ method: "input", title: `vera-permission ${JSON.stringify(payload)}` });
      text(`permission:${reply.cancelled ? "cancelled" : reply.value}`);
    }
    if (step.call) {
      const outcome = await runCall(step.call);
      text(`call:${step.call.id}:${outcome}`);
    }
    if (step.dialog) {
      const reply = await dialog(step.dialog);
      text(`dialog:${JSON.stringify(reply)}`);
    }
    if (step.together) for (const reply of await Promise.all(step.together.map((request) => dialog(request)))) text(`dialog:${JSON.stringify(reply)}`);
    if (step.subagent) subagentStep(step.subagent);
    if (step.awaitSubagentCancel) await until(`cancel:${step.awaitSubagentCancel}`);
    if (step.awaitSubagentSteer) await until(`steer:${step.awaitSubagentSteer}`);
    if (step.awaitSteer) await until("steer");
    if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
    if (step.die !== undefined) process.exit(step.die);
    if (step.waitAbort && !aborted) await new Promise((r) => { abortWaiter = r; });
  }
  turnRunning = false;
  const status = aborted ? "aborted" : (cfg.status ?? "completed");
  send({ type: "prompt_result", id: m.id, agentInvoked: true, status, ...(status === "error" ? { error: { message: cfg.errorMessage ?? "the model request failed", retryable: false } } : {}), sessionSettled: true });
  aborted = false;
}
