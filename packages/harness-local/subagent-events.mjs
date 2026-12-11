// Turns the sub-agent frames omp's RPC mode streams once the host subscribed (`set_subagent_subscription` at level `progress`: `subagent_lifecycle` and `subagent_progress`, `docs/rpc.md`,
// "Subagent subscriptions") into the typed `subagent` events `@assistant/harness/run-events.mjs` documents, one line per change of a sub-agent, so a run that fans out shows each of them
// in the task panel while it runs: its kind, what it is doing, its result and its cost (LOR-1116).
//
// A progress frame arrives as often as the sub-agent does something, so a change is written only when it says something new (the tool it is on, its intent, its description, its count of
// tool calls) and at most once a second per sub-agent; the last numbers it reported (its cost, its tokens) are kept and go out with the next such line and with the line that says it ended.
// That last line carries the sub-agent's result: omp does not put it in a frame, so it is read from the sub-agent's own transcript (`get_subagent_messages`, still readable after it ended)
// before the line is written.
//
// Pure but for the transcript read: it is handed an `emit(type, fields)` and an async `readResult(id)`.

const TASK_MAX = 300;
const DESCRIPTION_MAX = 200;
const INTENT_MAX = 200;
const TOOL_MAX = 200;
const RESULT_MAX = 6000;
const PROGRESS_EVERY_MS = 1000;
/** How long the end of a sub-agent waits for its transcript before it is reported without a result. */
const RESULT_WAIT_MS = 5000;

const clean = (s) => String(s ?? "").replace(/\u0000/g, "");
const limit = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s);
const text = (v, max) => (typeof v === "string" && v.trim() ? limit(clean(v).replace(/\s+/g, " ").trim(), max) : undefined);

/** The text of a message omp returns for a transcript: the string, or the text blocks of its content. */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim();
}

/** What a sub-agent ended with: the text of the last message it wrote, from `get_subagent_messages`'s answer. Null when it wrote none. */
export function resultOf(transcript) {
  const messages = Array.isArray(transcript?.messages) ? transcript.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "assistant") continue;
    const t = messageText(messages[i]);
    if (t) return limit(clean(t), RESULT_MAX);
  }
  return null;
}

export class SubagentMapper {
  /**
   * @param {(type: string, fields: Record<string, unknown>) => void} emit
   * @param {{ readResult?: (id: string) => Promise<string | null>, now?: () => number }} [deps] - `readResult` answers what a sub-agent that ended said last.
   */
  constructor(emit, { readResult = async () => null, now = () => Date.now() } = {}) {
    this.emit = emit;
    this.readResult = readResult;
    this.now = now;
    /** Per sub-agent id: what it last reported, what was last written (as a signature) and when. */
    this.state = new Map();
    /** The reads of results still going, so the end of the run can wait for them. */
    this.pending = new Set();
  }

  /** @param {any} frame - a `subagent_lifecycle` or `subagent_progress` frame. */
  push(frame) {
    if (frame?.type === "subagent_lifecycle") return this.#lifecycle(frame.payload ?? {});
    if (frame?.type === "subagent_progress") return this.#progress(frame.payload ?? {});
  }

  /** The sub-agents still running when omp's process or the run ended will never say so: each is closed as aborted, so no row stays "running" for ever. */
  abandon() {
    for (const entry of this.state.values()) {
      if (entry.ended) continue;
      entry.ended = true;
      this.#write(entry, "aborted");
    }
  }

  /** Resolves once every result being read is written (or gave up). */
  async settle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  #entry(id) {
    let entry = this.state.get(id);
    if (!entry) {
      entry = { fields: {}, written: null, writtenAt: Number.NEGATIVE_INFINITY, ended: false, timer: null };
      this.state.set(id, entry);
    }
    return entry;
  }

  /** What changes the line a reader sees: not the numbers that move all the time (tokens, cost, time), which ride on the next line. */
  #signature(entry) {
    const f = entry.fields;
    return JSON.stringify([f.description, f.intent, f.tool, f.toolCount, f.task]);
  }

  /** `progress`: a line about what it is doing counts toward the once-a-second bound; the line that says it started does not, so its first report is not held back. */
  #write(entry, status, extra = {}, progress = false) {
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.written = this.#signature(entry);
    if (progress) entry.writtenAt = this.now();
    const { id, ...rest } = entry.fields;
    this.emit("subagent", { id, ...rest, status, ...extra });
  }

  #lifecycle(p) {
    const id = typeof p.id === "string" ? p.id : null;
    if (!id) return;
    const entry = this.#entry(id);
    if (entry.ended) return;
    Object.assign(entry.fields, {
      id,
      ...(Number.isInteger(p.index) ? { index: p.index } : {}),
      ...(text(p.agent, 60) ? { agent: text(p.agent, 60) } : {}),
      ...(text(p.description, DESCRIPTION_MAX) ? { description: text(p.description, DESCRIPTION_MAX) } : {}),
      ...(typeof p.parentToolCallId === "string" ? { parentToolCallId: p.parentToolCallId } : {}),
    });
    if (p.status === "started") {
      this.#write(entry, "running");
      return;
    }
    if (p.status !== "completed" && p.status !== "failed" && p.status !== "aborted") return;
    entry.ended = true;
    clearTimeout(entry.timer);
    const status = p.status;
    const read = Promise.race([
      this.readResult(id).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), RESULT_WAIT_MS).unref()),
    ]).then((result) => this.#write(entry, status, result ? { result } : {}));
    this.pending.add(read);
    void read.finally(() => this.pending.delete(read));
  }

  #progress(p) {
    const progress = p.progress ?? {};
    const id = typeof progress.id === "string" ? progress.id : null;
    if (!id) return;
    const entry = this.#entry(id);
    if (entry.ended) return;
    const task = text(p.assignment, TASK_MAX) ?? text(p.task, TASK_MAX) ?? text(progress.assignment, TASK_MAX) ?? text(progress.task, TASK_MAX);
    const tool = text(progress.currentTool, 60);
    const toolArgs = text(progress.currentToolArgs, TOOL_MAX);
    Object.assign(entry.fields, {
      id,
      ...(Number.isInteger(p.index) ? { index: p.index } : {}),
      ...(text(p.agent, 60) ? { agent: text(p.agent, 60) } : {}),
      ...(text(progress.description, DESCRIPTION_MAX) ? { description: text(progress.description, DESCRIPTION_MAX) } : {}),
      ...(task ? { task } : {}),
      ...(typeof p.parentToolCallId === "string" ? { parentToolCallId: p.parentToolCallId } : {}),
      // What it is doing now: the intent it stated, else its own stage line; a call of its own that is running is the tool.
      intent: text(progress.lastIntent, INTENT_MAX) ?? text(progress.stage, INTENT_MAX) ?? null,
      tool: tool ? (toolArgs ? `${tool}: ${toolArgs}` : tool) : null,
      toolCount: Number.isFinite(progress.toolCount) ? progress.toolCount : null,
      tokens: Number.isFinite(progress.tokens) ? progress.tokens : null,
      costUsd: typeof progress.cost === "number" && progress.cost > 0 ? progress.cost : null,
      durationMs: Number.isFinite(progress.durationMs) ? progress.durationMs : null,
    });
    if (this.#signature(entry) === entry.written) return;
    const wait = PROGRESS_EVERY_MS - (this.now() - entry.writtenAt);
    if (wait <= 0) return this.#write(entry, "running", {}, true);
    // Too soon after the last line: the newest state goes out when the bound allows, if nothing else wrote it first.
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (!entry.ended && this.#signature(entry) !== entry.written) this.#write(entry, "running", {}, true);
      }, wait);
      entry.timer.unref();
    }
  }
}
