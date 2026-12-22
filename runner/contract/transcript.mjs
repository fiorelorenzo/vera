// A golden transcript is the RPC traffic of one scenario against the pinned omp: one JSON object per line, `{ launch, dir: "in" | "out" | "kill", frame }`, "in" being what
// the runner wrote. Ids, times and paths are replaced, and what the runner does not read (a turn's repeated messages, the catalog of commands) is left out, so a file
// changes only when omp's protocol does. `fake-omp.fixture.mjs` plays one back, and `compare` says whether a fresh run still has the shape of the recorded one.
import { readFileSync, writeFileSync } from "node:fs";

/** Frames omp sends on its own that a run ignores. */
const IGNORED = new Set(["available_commands_update", "advisor_cost_changed"]);
const TIMES = new Set(["timestamp", "completedAt", "duration", "ttft", "wallTimeMs", "lastUpdate"]);
/** Carried by omp for itself, not read by the runner. */
const PRIVATE = new Set(["partialArgs", "streamIndex", "partial"]);

const roles = (messages) => (messages ?? []).map((message) => ({ role: message.role }));

function prune(frame) {
  if (frame.type === "agent_end") return { ...frame, messages: roles(frame.messages) };
  if (frame.type === "turn_end") {
    const { role, stopReason, usage } = frame.message ?? {};
    return { ...frame, message: { role, stopReason, usage }, toolResults: roles(frame.toolResults) };
  }
  if (frame.type === "response" && frame.command === "get_state" && frame.data) {
    const { model, thinkingLevel, advisorEnabled, isStreaming, isSettled, sessionId, dumpTools, contextUsage } = frame.data;
    // (A transcript played back is pruned already: a name is then the string itself.)
    return { ...frame, data: { model: model && { provider: model.provider, id: model.id }, thinkingLevel, advisorEnabled, isStreaming, isSettled, sessionId, dumpTools: (dumpTools ?? []).map((tool) => tool.name ?? tool), contextUsage } };
  }
  return frame;
}

/** A value with what differs from run to run replaced. `runDir` is the run's directory. */
function scrub(value, runDir, key = "") {
  if (typeof value === "string") {
    return value
      .replaceAll(runDir, "<run>")
      .replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_/g, "")
      .replace(/took [\d.]+m?s/g, "took 0s")
      .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:0");
  }
  if (typeof value === "number") return TIMES.has(key) ? 0 : value;
  if (Array.isArray(value)) return value.map((item) => scrub(item, runDir, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== undefined && !PRIVATE.has(k)).map(([k, v]) => [k, scrub(v, runDir, k)]));
  return value;
}

/** Records what passes through a client into `entries`. */
export function createRecorder(runDir) {
  const entries = [];
  const hostCalls = new Map();
  const add = (launch, dir, frame) => {
    if (dir === "out" && IGNORED.has(frame.type)) return;
    let kept = scrub(prune(frame), runDir);
    if (frame.type === "host_tool_call") {
      hostCalls.set(frame.id, `host-${hostCalls.size + 1}`);
      kept = { ...kept, id: hostCalls.get(frame.id) };
    } else if (frame.type === "host_tool_result") kept = { ...kept, id: hostCalls.get(frame.id) };
    entries.push({ launch, dir, frame: kept });
  };
  return {
    entries,
    attach(client, launch) {
      client.on("sent", (frame) => add(launch, "in", frame));
      client.on("received", (frame) => add(launch, "out", frame));
    },
    killed(launch) {
      entries.push({ launch, dir: "kill" });
    },
  };
}

export const readTranscript = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

export const writeTranscript = (path, entries) => writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

/** What a frame is, as far as its shape goes: the type, and for the frames whose fields differ by subtype, the subtype too. */
export function kindOf(frame) {
  if (frame.type === "response") return `response:${frame.command}`;
  if (frame.type === "message_update") return `message_update:${frame.assistantMessageEvent?.type}`;
  if (frame.type === "message_start" || frame.type === "message_end") return `${frame.type}:${frame.message?.role}`;
  return frame.type;
}

/** Keys whose content is a tool's own business: that they are there, and of what type, is all the shape says. */
const OPAQUE = new Set(["details", "arguments", "args", "parameters"]);
const typeOf = (value) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
/** Values the runner decides on, which must be the same, not only of the same type. */
const DECIDED = new Set(["success", "status", "resumed", "cancelled", "command", "toolName", "code", "stopReason", "isError", "agentInvoked", "role", "isTerminal", "sessionSettled", "protocolVersion", "isStreaming"]);

function walk(value, path, key, shape) {
  const type = typeOf(value);
  if (path) {
    shape.paths.add(`${path}: ${type}`);
    if (DECIDED.has(key) && type !== "object" && type !== "array") shape.values.add(`${path} = ${JSON.stringify(value)}`);
  }
  if (OPAQUE.has(key)) return;
  if (type === "array") for (const item of value) walk(item, `${path}[]`, key, shape);
  else if (type === "object") for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, k, shape);
}

function shapes(entries) {
  const byKind = new Map();
  for (const { dir, frame } of entries) {
    if (dir !== "out") continue;
    const kind = kindOf(frame);
    if (!byKind.has(kind)) byKind.set(kind, { paths: new Set(), values: new Set() });
    walk(frame, "", "", byKind.get(kind));
  }
  return byKind;
}

/** The frames that say how a turn went, in the order they came. Deltas, queue snapshots and a tool's own events may interleave differently from run to run and are not listed. */
const ORDERED = /^(ready|response:prompt|agent_start|agent_end|turn_start|turn_end|message_end:.*|prompt_result|session_settled)$/;
export const orderOf = (entries) => entries.filter((e) => e.dir === "out").map((e) => kindOf(e.frame)).filter((kind) => ORDERED.test(kind));

/**
 * `problems`: what the recorded run had that this one lacks (a kind of frame, a field, a field's type, a value the runner decides on, the order). `additions`: fields and
 * frames this run has that the recorded one lacked; a newer omp that says more is not a problem.
 */
export function compare(golden, actual) {
  const problems = [];
  const additions = [];
  const expected = shapes(golden);
  const got = shapes(actual);
  for (const [kind, want] of expected) {
    const have = got.get(kind);
    if (!have) {
      problems.push(`${kind}: no such frame`);
      continue;
    }
    for (const path of want.paths) if (!have.paths.has(path)) problems.push(`${kind}: missing ${path}`);
    for (const value of want.values) if (!have.values.has(value)) problems.push(`${kind}: missing ${value}`);
    for (const path of have.paths) if (!want.paths.has(path)) additions.push(`${kind}: new ${path}`);
  }
  for (const kind of got.keys()) if (!expected.has(kind)) additions.push(`new frame ${kind}`);
  const wanted = orderOf(golden).join(" ");
  const seen = orderOf(actual).join(" ");
  if (wanted !== seen) problems.push(`order: expected ${wanted}; got ${seen}`);
  return { problems, additions };
}
