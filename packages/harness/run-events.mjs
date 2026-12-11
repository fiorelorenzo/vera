// The typed event log of one worker run (LOR-606, LOR-609): what a `WorkerRunner` implementation
// writes while a worker works, and the only thing dispatch reads to know what a run did. It
// replaces the text trace (`EXIT=`, `=== REPORT ===`, `=== COST ===`) the old terminal pipe used to write
// and `runOutput` used to parse: a stop reason, a report and a usage are fields now, not
// something found between two fences.
//
// One JSON object per line, appended to `runs/<identifier>.events.jsonl`. Every line has `seq`
// (1, 2, 3 ... in file order), `at` (ISO time) and `type`:
//
//   supervisor.started  { pid, sandbox }                 the process that owns the worker's stdio; `sandbox` is where the agent runs:
//                                                        always "container" (an agent runs in a container of the worker image and nowhere else)
//   run.started         { agent, sessionId, resumed }  the session exists; `agent` is { name, version } (version: null over RPC, which does not say)
//   message             { text, final }                  one whole agent message (consecutive chunks joined);
//                                                        `final` is true only for the last one of a turn
//   thought             { text, startedAt, endedAt }     the agent's reasoning, chunks joined like a message;
//                                                        `startedAt` / `endedAt` are ISO times of its first and last chunk
//   user                { text }                         a user message the agent echoed (chunks joined)
//   tool                { id, title, toolKind, status, input?, rawInput?, content?, locations? }
//                                                        one line per change of a tool call; `status` is
//                                                        pending | in_progress | completed | failed. Fold by `id`.
//                                                        `input` is a short label of what it does (the command, the
//                                                        path); `rawInput` is the agent's whole input; `content` is the
//                                                        whole content list, replaced by every event that carries it:
//                                                          { type: "text", text }
//                                                          { type: "diff", path, oldText, newText }
//                                                          { type: "terminal", terminalId, output }
//                                                          { type: "image", mimeType, uri } | { type: "link", name, uri }
//                                                        `locations` is [{ path, line }]. Older files carry `output`
//                                                        (a clipped text) instead of `content`.
//   plan                { entries: [{ content, status, priority }] }   the agent's plan, replaced whole each time
//   usage               { used, size, costUsd }          context used / window, and running cost when the agent says
//   commands            { commands: [{ name, description, hint }] }    the slash commands the agent offers (only in older runs: the agent's RPC mode sends none)
//   mode                { modeId }                       the agent's current mode (older runs)
//   config              { options }                      the agent's configuration options, as it sent them (older runs)
//   session.info        { title, updatedAt }             the agent's own title for the session (older runs)
//   notice              { severity, title, description } a notice the agent raised
//   permission          { id, title, toolKind, category, decision, reason, status, gateId?, outcome? }
//                                                        a tool call put to the permission gate and what became of it (an allowed read or edit is not written);
//                                                        `status` is decided | asked | answered
//   subagent            { id, index, agent, status, description?, task?, parentToolCallId?, intent?, tool?, toolCount?, tokens?, costUsd?, durationMs?, result? }
//                                                        one sub-agent the agent started (a `task` call fans out to several): `status` is running | completed | failed | aborted.
//                                                        One line per change; fold by `id`, a field a later line leaves out keeps its last value. `intent` and `tool` are what it is
//                                                        doing now, `result` is its last message once it ended, `costUsd` what it has cost so far (null when the agent does not say)
//   person              { id, to, text, via }            what the person wrote to a running agent from the panel, as the agent took it: `to` is "agent" or a sub-agent's id,
//                                                        `via` is "steer" (it interrupts at the next step), "follow_up" (it waits for the agent to be idle) or "subagent"
//   plan.proposed       { id, title, status, gateId?, feedback?, text? }
//                                                        the agent proposed a plan and waits for the person: `status` is asked | approved | refine | cancelled | expired; `refine` carries the
//                                                        person's `feedback`, `text` is the plan as the person was shown it. Fold by `id` (the `propose` call's id)
//   ask                 { id, status, gateId?, text?, answers? }
//                                                        the agent asked a question with its `ask` tool and waits for the person: `status` is asked | answered | cancelled | refused | expired, `text`
//                                                        is the form as plain text, `answers` what the person chose or typed, as one line per question. Fold by `id` (the dialog's id)
//   control.result      { reqId, action, ok, via?, error? }
//                                                        the supervisor's answer to one thing the head asked of it through the run's control file (`run-control.mjs`): not drawn, read by the caller that waits for it
//   agent.exited        { code, signal, stderr }         the agent process ended before the run did
//   agent.resumed       { via, attempt }                 a new agent process reopened the session (`via`: "open_session"; older runs: "resume" or "load")
//   needs-login         { message }                      the agent is not signed in; the run ends here
//   error               { message }
//   truncated           { maxBytes }                     the file reached its size cap (`dispatch.eventsMaxBytes`): from
//                                                        here only `permission`, `usage`, a final `message` and
//                                                        `run.ended` are still written, so the file stays bounded
//   run.ended           { ok, stopReason, exitCode, report, usage, durationMs, error? }
//                                                        always the last line; `usage` is { inputTokens, outputTokens,
//                                                        cachedTokens, costUsd, model, ... } as far as the agent reports it
//
// `stopReason` is `end_turn` (the agent's turn completed), `cancelled` (it was aborted) or one the supervisor says: `needs-login`, `agent-exited`, `error`.

import { existsSync, readFileSync } from "node:fs";

/**
 * @typedef {Object} RunEvent
 * @property {number} seq
 * @property {string} at
 * @property {string} type
 */

/** Every line of an events file that parses. A torn last line (the writer is mid-append) is skipped. */
export function parseRunEvents(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.type === "string") out.push(e);
    } catch {
      // a partial line: the next read sees it whole
    }
  }
  return out;
}

/** @returns {RunEvent[]} empty when the file does not exist yet. */
export function readRunEvents(file) {
  if (!file || !existsSync(file)) return [];
  try {
    return parseRunEvents(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

const PAGE_MAX_CHARS = 1_048_576;

/**
 * One page of an events file for a reader that follows it: the events after `cursor` lines (a line is an event and
 * `seq` is its line number, so `cursor` is the `seq` of the last event the reader has, 0 for the start), at most
 * `limit` of them and about `maxChars` of text (always at least one). `nextCursor` is the line the next page starts
 * after, `more` whether a whole line is already waiting past this page. A torn last line (the writer is mid-append)
 * is not taken: the next read sees it whole. A line that does not parse is skipped and still counted.
 *
 * @returns {{ events: RunEvent[], nextCursor: number, more: boolean }}
 */
export function readRunEventsPage(file, { cursor = 0, limit = 200, maxChars = PAGE_MAX_CHARS } = {}) {
  let text = "";
  try {
    text = file && existsSync(file) ? readFileSync(file, "utf8") : "";
  } catch {
    text = "";
  }
  let pos = 0;
  let line = 0;
  while (line < cursor) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) return { events: [], nextCursor: line, more: false };
    pos = nl + 1;
    line += 1;
  }
  const events = [];
  let size = 0;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) return { events, nextCursor: line, more: false };
    if (events.length >= limit || (events.length > 0 && size >= maxChars)) return { events, nextCursor: line, more: true };
    const raw = text.slice(pos, nl);
    pos = nl + 1;
    line += 1;
    size += raw.length;
    try {
      const e = JSON.parse(raw);
      if (e && typeof e.type === "string") events.push(e);
    } catch {
      // not an event: counted, not returned
    }
  }
}

const STOP_OK = new Set(["end_turn"]);

/** The text a tool call's content list stands for: its text and terminal output, a diff as one `edited <path>` line. */
export function contentText(content) {
  const parts = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "text" && block.text) parts.push(block.text);
    else if (block?.type === "terminal" && block.output) parts.push(block.output);
    else if (block?.type === "diff" && block.path) parts.push(`edited ${block.path}`);
  }
  return parts.join("\n").trim() || null;
}

const PANEL_OUTPUT_MAX = 600;
const PANEL_INPUT_MAX = 400;

/**
 * The rows the live panel's SSE re-sends every poll: the same rows without the heavy fields (a tool call's
 * `rawInput`, `content` and `locations`, a thought's text), with `output` and `input` cut for display. The
 * whole transcript is what the paged events read returns, never this.
 */
export function liteRows(rows) {
  const clip = (s, n) => (typeof s === "string" && s.length > n ? `${s.slice(0, n)}…` : s);
  const lite = [];
  for (const row of rows) {
    if (row.type === "thought" || row.type === "user") continue;
    if (row.type !== "tool") { lite.push(row); continue; }
    const { rawInput: _raw, content: _content, locations: _locations, ...rest } = row;
    lite.push({ ...rest, input: clip(row.input, PANEL_INPUT_MAX), output: clip(row.output, PANEL_OUTPUT_MAX) });
  }
  return lite;
}

/**
 * Folds an event list into what a screen or a report needs.
 *
 * `rows` is the live log in the order things happened, with a tool call as ONE row that changes
 * from running to done (a later `tool` event with the same id updates it in place); messages,
 * permission questions and notable lines are rows of their own. `report` is the worker's last
 * message: the answer, read back in a chat.
 *
 * @param {RunEvent[]} events
 */
export function foldRunEvents(events) {
  const rows = [];
  const toolAt = new Map();
  const permAt = new Map();
  let started = null;
  let ended = null;
  let plan = null;
  let usage = null;
  let lastMessage = null;
  let finalMessage = null;
  let needsLogin = null;
  let error = null;
  let commands = null;
  let mode = null;
  let config = null;
  let title = null;
  let truncated = null;
  const subagents = new Map();
  const proposalAt = new Map();
  const askAt = new Map();

  for (const e of events) {
    switch (e.type) {
      case "subagent": {
        const prior = subagents.get(e.id);
        const row = prior ?? { id: e.id, index: e.index ?? subagents.size, agent: e.agent ?? "task", status: "running", description: null, task: null, parentToolCallId: null, intent: null, tool: null, toolCount: null, tokens: null, costUsd: null, durationMs: null, result: null, startedAt: e.at, endedAt: null };
        if (!prior) subagents.set(e.id, row);
        for (const key of ["agent", "status", "description", "task", "parentToolCallId", "intent", "tool", "toolCount", "tokens", "costUsd", "durationMs", "result"]) if (e[key] !== undefined) row[key] = e[key];
        if (Number.isInteger(e.index)) row.index = e.index;
        if (row.status !== "running") {
          row.endedAt = e.at;
          row.intent = null;
          row.tool = null;
        }
        break;
      }
      case "person":
        rows.push({ id: `w${e.seq}`, type: "person", at: e.at, to: e.to ?? "agent", text: String(e.text ?? ""), via: e.via ?? "steer" });
        break;
      case "plan.proposed": {
        const prior = proposalAt.get(e.id);
        if (prior === undefined) {
          proposalAt.set(e.id, rows.length);
          rows.push({ id: `pp${e.id}`, type: "plan-proposal", at: e.at, title: e.title ?? "", status: e.status ?? "asked", gateId: e.gateId ?? null, feedback: e.feedback ?? null, text: e.text ?? null });
        } else {
          const row = rows[prior];
          row.status = e.status ?? row.status;
          if (e.feedback != null) row.feedback = e.feedback;
          if (e.gateId != null) row.gateId = e.gateId;
          if (e.text != null) row.text = e.text;
        }
        break;
      }
      case "ask": {
        const prior = askAt.get(e.id);
        if (prior === undefined) {
          askAt.set(e.id, rows.length);
          rows.push({ id: `aq${e.id}`, type: "ask", at: e.at, status: e.status ?? "asked", gateId: e.gateId ?? null, text: e.text ?? null, answers: e.answers ?? null });
        } else {
          const row = rows[prior];
          row.status = e.status ?? row.status;
          if (e.answers != null) row.answers = e.answers;
          if (e.gateId != null) row.gateId = e.gateId;
          if (e.text != null) row.text = e.text;
        }
        break;
      }
      case "run.started":
        started = e;
        break;
      case "message": {
        const text = String(e.text ?? "").trim();
        if (!text) break;
        lastMessage = text;
        if (e.final) finalMessage = text;
        rows.push({ id: `m${e.seq}`, type: "message", at: e.at, text, final: e.final === true });
        break;
      }
      case "tool": {
        const prior = toolAt.get(e.id);
        if (prior === undefined) {
          toolAt.set(e.id, rows.length);
          rows.push({ id: e.id, type: "tool", at: e.at, endedAt: null, title: e.title ?? "", toolKind: e.toolKind ?? "other", status: e.status ?? "pending", input: e.input ?? null, rawInput: e.rawInput ?? null, content: Array.isArray(e.content) ? e.content : null, locations: Array.isArray(e.locations) ? e.locations : null, output: contentText(e.content) ?? e.output ?? null });
        } else {
          const row = rows[prior];
          if (e.title) row.title = e.title;
          if (e.toolKind) row.toolKind = e.toolKind;
          if (e.status) row.status = e.status;
          if (e.input != null) row.input = e.input;
          if (e.rawInput != null) row.rawInput = e.rawInput;
          if (Array.isArray(e.content)) { row.content = e.content; row.output = contentText(e.content); }
          if (Array.isArray(e.locations)) row.locations = e.locations;
          if (e.output != null) row.output = e.output;
        }
        if (e.status === "completed" || e.status === "failed") rows[toolAt.get(e.id)].endedAt = e.at;
        break;
      }
      case "plan":
        plan = Array.isArray(e.entries) ? e.entries : plan;
        break;
      case "usage":
        usage = { ...(usage ?? {}), used: e.used ?? usage?.used ?? null, size: e.size ?? usage?.size ?? null, costUsd: e.costUsd ?? usage?.costUsd ?? null };
        break;
      case "thought": {
        const text = String(e.text ?? "").trim();
        if (!text) break;
        rows.push({ id: `h${e.seq}`, type: "thought", at: e.startedAt ?? e.at, endedAt: e.endedAt ?? e.at, text });
        break;
      }
      case "user": {
        const text = String(e.text ?? "").trim();
        if (text) rows.push({ id: `u${e.seq}`, type: "user", at: e.at, text });
        break;
      }
      case "commands":
        commands = Array.isArray(e.commands) ? e.commands : commands;
        break;
      case "mode":
        mode = e.modeId ?? mode;
        break;
      case "config":
        config = Array.isArray(e.options) ? e.options : config;
        break;
      case "session.info":
        title = e.title ?? title;
        break;
      case "notice":
        rows.push({ id: `n${e.seq}`, type: "info", at: e.at, severity: e.severity ?? "info", text: [e.title, e.description].filter(Boolean).join(": ") });
        break;
      case "truncated":
        truncated = { at: e.at, maxBytes: e.maxBytes ?? null };
        rows.push({ id: `t${e.seq}`, type: "info", at: e.at, text: "the transcript reached its size limit: what the agent did after this point is not kept, only its permission questions, its usage and its final answer" });
        break;
      case "permission": {
        const prior = permAt.get(e.id);
        if (prior === undefined) {
          permAt.set(e.id, rows.length);
          rows.push({ id: `p${e.id}`, type: "permission", at: e.at, title: e.title ?? "", category: e.category ?? null, decision: e.decision, reason: e.reason ?? "", status: e.status, outcome: e.outcome ?? null });
        } else {
          const row = rows[prior];
          row.status = e.status ?? row.status;
          row.outcome = e.outcome ?? row.outcome;
          row.decision = e.decision ?? row.decision;
        }
        break;
      }
      case "agent.exited":
        rows.push({ id: `x${e.seq}`, type: "info", at: e.at, text: `the agent process ended (${e.signal ?? `code ${e.code}`})` });
        break;
      case "agent.resumed":
        rows.push({ id: `r${e.seq}`, type: "info", at: e.at, text: `the agent was restarted and reopened its session (${e.via})` });
        break;
      case "needs-login":
        needsLogin = { message: e.message ?? "" };
        rows.push({ id: `l${e.seq}`, type: "error", at: e.at, text: e.message ?? "the agent is not signed in" });
        break;
      case "error":
        error = String(e.message ?? "");
        rows.push({ id: `e${e.seq}`, type: "error", at: e.at, text: error });
        break;
      case "run.ended":
        ended = e;
        break;
      default:
        break;
    }
  }

  const report = ended?.report ?? finalMessage ?? null;
  return {
    agent: started?.agent ?? null,
    sessionId: started?.sessionId ?? null,
    startedAt: started?.at ?? events[0]?.at ?? null,
    endedAt: ended?.at ?? null,
    finished: ended !== null,
    ok: ended ? ended.ok === true : null,
    stopReason: ended?.stopReason ?? null,
    exitCode: ended?.exitCode ?? null,
    needsLogin,
    error: ended?.error ?? error,
    plan,
    subagents: [...subagents.values()].sort((a, b) => a.index - b.index),
    commands,
    mode,
    config,
    title,
    truncated,
    usage: ended?.usage ?? usage,
    report: report ? String(report).trim() || null : (lastMessage && ended ? lastMessage : null),
    rows,
  };
}

/** The exit code a stop reason stands for: 0 only for a turn that ended on its own. */
export function exitCodeOf(stopReason) {
  if (STOP_OK.has(stopReason)) return 0;
  if (stopReason === "cancelled") return 130;
  if (stopReason === "needs-login") return 3;
  return 1;
}

/**
 * The trace as plain lines, for the model's `run_output` and for a human tailing a file: the
 * same information the rows carry, one line each. A tool call is one line carrying its
 * latest status.
 *
 * @param {ReturnType<typeof foldRunEvents>} folded
 */
export function renderRunText(folded) {
  const clock = (at) => String(at ?? "").slice(11, 19);
  const lines = [];
  for (const row of folded.rows) {
    if (row.type === "thought" || row.type === "user") continue;
    if (row.type === "tool") {
      const mark = row.status === "completed" ? "ok" : row.status === "failed" ? "FAILED" : "...";
      const tail = row.status === "failed" && row.output ? `: ${String(row.output).replace(/\s+/g, " ").slice(0, 300)}` : "";
      lines.push(`${clock(row.at)} ${mark} ${row.title}${tail}`);
    } else if (row.type === "message") {
      lines.push(`${clock(row.at)} . ${row.text.replace(/\s+/g, " ").slice(0, 300)}`);
    } else if (row.type === "person") {
      lines.push(`${clock(row.at)} the person wrote to ${row.to === "agent" ? "the agent" : `sub-agent ${row.to}`}: ${row.text.replace(/\s+/g, " ").slice(0, 300)}`);
    } else if (row.type === "plan-proposal") {
      lines.push(`${clock(row.at)} plan "${row.title}" ${row.status}${row.feedback ? `: ${row.feedback.replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
    } else if (row.type === "ask") {
      lines.push(`${clock(row.at)} question ${row.status}${row.answers ? `: ${String(row.answers).replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
    } else if (row.type === "permission") {
      lines.push(`${clock(row.at)} permission ${row.status}${row.outcome ? ` (${row.outcome})` : ""}: ${row.title}${row.reason ? `: ${row.reason}` : ""}`);
    } else {
      lines.push(`${clock(row.at)} ${row.text}`);
    }
  }
  return lines;
}
