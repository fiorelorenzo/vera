// Turns the session events omp's RPC mode streams (`omp --mode rpc`, `docs/rpc.md`, "Event Stream Schema") into the typed events
// `@assistant/harness/run-events.mjs` documents. Pure: it is handed a callback for each event and holds only the small amount of state the
// mapping needs (the text being assembled, what each tool call last said).
//
// It keeps what omp sent, whole: assistant text and reasoning (each joined into one event), tool calls with their whole input, their content (text, a
// diff as path + old + new text) and the paths they touch, the plan (omp's todo list), notices and usage. Nothing is cut here: the size of a run's
// log is bounded as a whole, by bytes, by the event writer (`worker-supervisor.mjs`, `dispatch.eventsMaxBytes`).
//
// What it drops: the events the panel shows nothing of (`RPC_EVENTS` is what the supervisor asks omp to send at all), a repeat of a tool call's
// content that changes nothing a screen can show, and tool calls omp makes to talk to its own agents.

import { isAbsolute, resolve } from "node:path";
import { kindOf } from "./run-guards.mjs";

/**
 * The session events the supervisor asks omp to forward (`set_event_filter`): the panel shows messages, reasoning, tool calls, the plan, notices and the
 * turn's end, which is when the usage is read. A `message_update` is asked for as a delta (`messageUpdates: "delta"`): the text that was added, not the whole message again.
 */
export const RPC_EVENTS = Object.freeze([
  "message_update", "turn_end", "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "todo_reminder", "todo_auto_clear", "notice", "auto_retry_start", "retry_fallback_applied",
]);

const LABEL_MAX = 300;
const TEXT_MAX = 4000;
const USAGE_EVERY_MS = 2000;
// A command streaming its output sends many updates; the content of one is written at most this often.
const CONTENT_EVERY_MS = 1000;

const clean = (s) => String(s ?? "").replace(/\u0000/g, "");
const limit = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** The one-line "what it is doing" of a tool call: the command, the path, else the input as JSON. A label, not the input: the whole input travels as `rawInput`. */
export function inputLabel(raw) {
  const label = (s) => limit(clean(s), LABEL_MAX);
  if (raw == null) return null;
  if (typeof raw === "string") return label(raw);
  if (typeof raw !== "object") return label(raw);
  for (const key of ["command", "cmd", "path", "file_path", "filePath", "file", "pattern", "query", "url"]) {
    if (typeof raw[key] === "string" && raw[key]) return label(raw[key]);
  }
  try { return label(JSON.stringify(raw)); } catch { return null; }
}

const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
const isCommandTool = (name) => name === "bash" || name === "shell" || name === "exec";

/** What a command or an eval cell is going to run, as text: `$ <command>`, or `[<language>] <title>` then the code of each cell. */
function startText(name, args) {
  if (isCommandTool(name)) {
    const command = str(args?.command);
    return command ? limit(`$ ${command}`, TEXT_MAX) : undefined;
  }
  if (name === "eval" && args && typeof args === "object") {
    const cells = Array.isArray(args.cells) ? args.cells : typeof args.code === "string" ? [args] : [];
    const lines = [];
    for (const cell of cells) {
      const code = str(cell?.code);
      if (!code) continue;
      lines.push(cell.title ? `[${str(cell.language) ?? "?"}] ${cell.title}` : `[${str(cell.language) ?? "?"}]`, code);
    }
    return lines.length ? limit(lines.join("\n"), TEXT_MAX) : undefined;
  }
  return undefined;
}

const INTERNAL_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The title of a tool call: the command, else what omp says the call is for (`intent`), else its tool and its subject. */
export function titleOf(name, args, intent) {
  const text = startText(name, args);
  if (text) return text;
  const said = str(intent?.trim?.()) ?? str(args?._i?.trim?.());
  if (said) return limit(clean(said), LABEL_MAX);
  const subject = str(args?.path) ?? str(args?.command) ?? str(args?.pattern) ?? str(args?.query);
  if (subject) return INTERNAL_URL.test(subject) ? subject : `${name}: ${subject}`;
  return name;
}

/** The files a call names, absolute: where a screen would open them. */
function locationsOf(args, cwd) {
  const out = [];
  for (const key of ["path", "oldPath", "newPath"]) {
    const p = str(args?.[key]);
    if (!p || INTERNAL_URL.test(p)) continue;
    const path = cwd && !isAbsolute(p) ? resolve(cwd, p) : p;
    if (!out.some((l) => l.path === path)) out.push({ path, line: null });
  }
  return out;
}

/** A tool result's `content` (omp's blocks) as the event's blocks, then the diffs of the files it edited. */
function resultContent(result) {
  const out = [];
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type === "text" && block.text) out.push({ type: "text", text: clean(block.text) });
    // The bytes are not kept: a log is text, and an image would fill its budget alone.
    else if (block?.type === "image") out.push({ type: "image", mimeType: block.mimeType ?? null, uri: null });
  }
  const details = result?.details;
  const entries = Array.isArray(details?.perFileResults) ? details.perFileResults : details && typeof details === "object" ? [details] : [];
  for (const e of entries) {
    if (!e || e.isError === true || !str(e.path)) continue;
    if (typeof e.oldText !== "string" && typeof e.newText !== "string") continue;
    out.push({ type: "diff", path: e.path, oldText: typeof e.oldText === "string" ? clean(e.oldText) : null, newText: clean(e.newText ?? "") });
  }
  return out;
}

const PLAN_STATUS = { pending: "pending", in_progress: "in_progress", completed: "completed", abandoned: "completed" };
const planEntry = (t) => ({ content: String(t.content), status: PLAN_STATUS[t.status] ?? "pending", priority: "medium" });

/** The tasks of every phase of a todo list, in order. */
function todoEntries(phases) {
  const out = [];
  for (const phase of Array.isArray(phases) ? phases : []) {
    for (const task of Array.isArray(phase?.tasks) ? phase.tasks : []) if (typeof task?.content === "string" && task.content) out.push(planEntry(task));
  }
  return out;
}

/** A write to a coordination URL is omp's agents talking to each other, not work: it stays off the log. */
const internalMessage = (name, args) => name === "write" && typeof args?.path === "string" && /^(agent|irc|peer):\/\//.test(args.path);

export class EventMapper {
  /** @param {(type: string, fields: Record<string, unknown>) => void} emit */
  constructor(emit, { now = () => Date.now(), cwd = null } = {}) {
    this.emit = emit;
    this.now = now;
    this.cwd = cwd;
    /** The text being assembled, per kind: { text, startedAt, endedAt, messageId }. */
    this.pending = { message: null, thought: null };
    /** Per tool call id: its tool, input, last status and what was last written of its content. */
    this.tools = new Map();
    /** The latest usage omp reported, kept for the end-of-run record. */
    this.usage = null;
    this.usagePending = false;
    this.usageSentAt = 0;
    /** The last whole message, whether or not it was flagged final: the fallback report. */
    this.lastMessage = null;
  }

  /** @param {any} frame - one session event frame. */
  push(frame) {
    switch (frame.type) {
      case "message_update":
        return this.#messageUpdate(frame);
      case "tool_execution_start":
        return this.#toolStart(frame);
      case "tool_execution_update":
        return this.#toolUpdate(frame);
      case "tool_execution_end":
        return this.#toolEnd(frame);
      case "todo_reminder":
        this.#flushPending();
        this.emit("plan", { entries: (frame.todos ?? []).filter((t) => typeof t?.content === "string").map(planEntry) });
        return;
      case "todo_auto_clear":
        this.emit("plan", { entries: [] });
        return;
      case "notice":
        this.#notice(frame.level ?? "info", frame.message, frame.source);
        return;
      case "auto_retry_start":
        this.#notice("warning", `Retrying after an error (attempt ${frame.attempt} of ${frame.maxAttempts})`, frame.errorMessage);
        return;
      case "retry_fallback_applied":
        this.#notice("warning", `Switched model: ${frame.from} to ${frame.to}`, frame.reason);
        return;
      default:
        return;
    }
  }

  /**
   * The usage as `get_session_stats` reports it: the context window in use, its size and the cost so far. Written at most every two seconds.
   * @param {{ cost?: number, contextUsage?: { tokens?: number | null, contextWindow?: number | null } }} stats
   */
  reportUsage(stats) {
    this.usage = {
      used: stats?.contextUsage?.tokens ?? null,
      size: stats?.contextUsage?.contextWindow ?? null,
      costUsd: typeof stats?.cost === "number" && stats.cost > 0 ? stats.cost : null,
    };
    this.usagePending = true;
    if (this.now() - this.usageSentAt >= USAGE_EVERY_MS) this.flushUsage();
  }

  /** Emits the text being assembled, if there is any: reasoning first, then the message. `final` marks the last message of a turn. */
  flushMessage(final) {
    this.#flushKind("thought");
    return this.#flushKind("message", final);
  }

  /** The tool calls that were running when omp's process ended will never report: each is closed as failed, so no row stays "running" for ever. */
  abandonTools(reason) {
    for (const [id, state] of this.tools) {
      this.emit("tool", { id, status: "failed", content: [...(state.start ?? []), { type: "text", text: reason }] });
    }
    this.tools.clear();
  }

  flushUsage() {
    if (!this.usage || !this.usagePending) return;
    this.usagePending = false;
    this.usageSentAt = this.now();
    this.emit("usage", this.usage);
  }

  // --- text -----------------------------------------------------------------------------------

  #messageUpdate(frame) {
    const ev = frame.assistantMessageEvent;
    if (ev?.type === "text_delta") this.#chunk("message", ev.delta, frame.messageId);
    else if (ev?.type === "thinking_delta") this.#chunk("thought", ev.delta, frame.messageId);
  }

  #chunk(kind, text, messageId) {
    if (typeof text !== "string" || !text) return;
    const at = this.now();
    const prior = this.pending[kind];
    // A chunk of another message ends the one being assembled.
    if (prior && messageId && prior.messageId && messageId !== prior.messageId) this.#flushKind(kind);
    const other = kind === "message" ? "thought" : "message";
    this.#flushKind(other);
    const cur = this.pending[kind];
    if (cur) {
      cur.text += clean(text);
      cur.endedAt = at;
    } else {
      this.pending[kind] = { text: clean(text), startedAt: at, endedAt: at, messageId: messageId ?? null };
    }
  }

  #flushPending() {
    this.#flushKind("thought");
    this.#flushKind("message", false);
  }

  #flushKind(kind, final = false) {
    const p = this.pending[kind];
    this.pending[kind] = null;
    const text = p?.text.trim();
    if (!text) return false;
    if (kind === "message") {
      this.lastMessage = text;
      this.emit("message", { text, final });
    } else {
      this.emit("thought", { text, startedAt: new Date(p.startedAt).toISOString(), endedAt: new Date(p.endedAt).toISOString() });
    }
    return true;
  }

  #notice(severity, message, detail) {
    this.#flushPending();
    this.emit("notice", { severity, title: limit(clean(message), LABEL_MAX), description: detail ? clean(detail) : null });
  }

  // --- tool calls -----------------------------------------------------------------------------

  #toolStart(frame) {
    this.#flushPending();
    const { toolCallId: id, toolName: name, args } = frame;
    if (internalMessage(name, args)) return;
    const kind = kindOf(name);
    const first = startText(name, args);
    const state = { name, args, status: "in_progress", start: first ? [{ type: "text", text: first }] : null, sent: null, sentAt: 0 };
    this.tools.set(id, state);
    const locations = locationsOf(args, this.cwd);
    this.emit("tool", {
      id,
      title: titleOf(name, args, frame.intent),
      toolKind: kind === "eval" ? "execute" : kind,
      status: "in_progress",
      input: inputLabel(args),
      ...(args != null ? { rawInput: args } : {}),
      ...(state.start ? { content: this.#sent(state, state.start) } : {}),
      ...(locations.length ? { locations } : {}),
    });
  }

  /** Marks `content` as written for this tool call and returns it. */
  #sent(state, content) {
    state.sent = JSON.stringify(content);
    state.sentAt = this.now();
    return content;
  }

  /** The call's content after this result: what it said it would run, then what came back, the same line not twice. */
  #contentOf(state, result) {
    const blocks = [...(state.start ?? [])];
    for (const b of resultContent(result)) if (!(b.type === "text" && blocks.some((x) => x.type === "text" && x.text === b.text))) blocks.push(b);
    return blocks;
  }

  #toolUpdate(frame) {
    const state = this.tools.get(frame.toolCallId);
    if (!state) return;
    const content = this.#contentOf(state, frame.partialResult);
    if (!content.length || JSON.stringify(content) === state.sent || this.now() - state.sentAt < CONTENT_EVERY_MS) return;
    this.emit("tool", { id: frame.toolCallId, status: "in_progress", content: this.#sent(state, content) });
  }

  #toolEnd(frame) {
    const state = this.tools.get(frame.toolCallId);
    if (!state) return;
    this.tools.delete(frame.toolCallId);
    const content = this.#contentOf(state, frame.result);
    const locations = [...locationsOf(frame.result?.details, this.cwd)];
    this.emit("tool", {
      id: frame.toolCallId,
      status: frame.isError ? "failed" : "completed",
      ...(content.length ? { content } : {}),
      ...(locations.length ? { locations } : {}),
    });
    if (state.name === "todo" && !frame.isError && Array.isArray(frame.result?.details?.phases)) {
      this.emit("plan", { entries: todoEntries(frame.result.details.phases) });
    }
  }
}
