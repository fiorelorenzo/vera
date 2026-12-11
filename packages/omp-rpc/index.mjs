// A small client for omp's RPC mode (`omp --mode rpc`, protocol v2) over stdio, for dispatch's workers (LOR-1115).
//
// What a headless dispatch run needs and nothing else: the `ready` frame and `negotiate_protocol`, `open_session` (a run's session
// directory, so a resumed run reopens its conversation), `set_event_filter`, `prompt` (answered once, by the `prompt_result` frame that
// follows its response), `abort`, the session events as they stream, and `extension_ui_request` dialogs answered through a callback.
// The reference is omp's `docs/rpc.md`, `packages/coding-agent/src/modes/rpc/rpc-types.ts` and the Python client `sdk/python/omp-rpc`.
// Two behaviours differ from a UI client on purpose:
//   - a dialog this client was not given an answer for is answered cancelled, never ignored: ignoring it leaves a tool call waiting
//     for ever, and a cancelled dialog reads as a refusal;
//   - every command but a turn has a deadline, so a process that never answers (an omp stuck before `ready`) turns into an error the
//     caller can report instead of a hung run.
//
// Wire format: one JSON object per line on the process's stdin/stdout (not JSON-RPC). Protocol v2 wraps a frame over 1 MiB in
// `rpc_chunk` frames, which `FrameDecoder` reassembles (omp's own `RpcFrameDecoder` is the model for its checks).
//
// A client is built either from a spawn config (`command`, `args`, `cwd`, `env`) or from an already-spawned child with piped stdio
// (`child`), which is how tests drive a fake omp.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export const PROTOCOL_VERSION = 2;

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const CHUNK_PAYLOAD_BYTES = 256 * 1024;

/** Last bytes of the process's stderr kept for an error message: enough for a stack trace or a "please log in" line, small enough to put in a record. */
const STDERR_KEEP = 4000;

/** Deadlines in ms. A turn (`prompt`'s `prompt_result`) has none: it is as long as the work is, and the caller aborts it. */
const DEFAULT_TIMEOUTS = {
  ready: 60_000, negotiate_protocol: 15_000, open_session: 120_000, set_event_filter: 15_000, get_state: 30_000, get_session_stats: 30_000, prompt: 60_000, abort: 30_000,
  // Messages to the agent and its sub-agents are answered once omp accepted them (queued, or a new turn started), which is quick; `steer_subagent` for a sub-agent between turns waits for that turn to start.
  steer: 30_000, follow_up: 30_000, set_subagent_subscription: 15_000, get_subagents: 30_000, get_subagent_messages: 30_000, cancel_subagent: 30_000, steer_subagent: 30_000,
};

/** A failed command, or the process going away under one. */
export class OmpRpcError extends Error {
  /** @param {string} message @param {{ command?: string, code?: string, exited?: boolean, timedOut?: boolean }} [extra] */
  constructor(message, extra = {}) {
    super(message);
    this.name = "OmpRpcError";
    this.command = extra.command ?? null;
    this.code = extra.code ?? null;
    this.exited = extra.exited === true;
    this.timedOut = extra.timedOut === true;
  }

  /** omp words a missing login as "No model selected. Use /login ..." or "No API key found for <provider>"; a provider's own refusal is a 401. */
  get authRequired() {
    return /auth(entication)?[ _-]?required|not (logged|signed) in|please (log ?in|sign ?in)|invalid api key|unauthori[sz]ed|\/login|no api key found|no model selected/i.test(this.message);
  }
}

/** Rebuilds the logical frames of a v2 stream: a plain object is itself, `rpc_chunk`s are joined, anything out of order is an error. */
export class FrameDecoder {
  #pending = null;

  /** @param {any} value - one parsed line. @returns {object | undefined} a whole frame, or undefined while a chunk sequence is incomplete. */
  push(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("rpc frame must be an object");
    if (value.type !== "rpc_chunk") {
      if (this.#pending) throw new Error("rpc chunk sequence interrupted");
      return value;
    }
    const { chunkId, index, count, byteLength } = value;
    const ints = [index, count, byteLength].every((n) => Number.isSafeInteger(n));
    if (typeof chunkId !== "string" || !chunkId || chunkId.length > 128 || !ints || index < 0 || count < 2 || index >= count || count > Math.ceil(MAX_REASSEMBLED_BYTES / CHUNK_PAYLOAD_BYTES) || byteLength < MAX_FRAME_BYTES || byteLength > MAX_REASSEMBLED_BYTES) {
      throw new Error("invalid rpc chunk metadata");
    }
    const bytes = Buffer.from(String(value.data ?? ""), "base64");
    if (bytes.byteLength > CHUNK_PAYLOAD_BYTES) throw new Error("rpc chunk payload exceeds the transport limit");
    if (!this.#pending) {
      if (index !== 0) throw new Error("rpc chunk sequence must start at index 0");
      this.#pending = { chunkId, count, byteLength, next: 0, chunks: [], received: 0 };
    }
    const p = this.#pending;
    if (p.chunkId !== chunkId || p.count !== count || p.byteLength !== byteLength || p.next !== index) throw new Error("rpc chunk sequence mismatch");
    p.chunks.push(bytes);
    p.received += bytes.byteLength;
    p.next += 1;
    if (p.received > p.byteLength) throw new Error("rpc chunk sequence exceeds declared length");
    if (p.next < p.count) return undefined;
    this.#pending = null;
    if (p.received !== p.byteLength) throw new Error("rpc chunk sequence length mismatch");
    const frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(p.chunks)));
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) throw new Error("rpc frame must be an object");
    return frame;
  }
}

/** The answer to a dialog this client cannot give: every kind reads it as a refusal. */
const CANCELLED = Object.freeze({ cancelled: true });

/** Dialog methods that wait for an `extension_ui_response`; the rest (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`, `open_url`, `cancel`) are one-way. */
const DIALOGS = new Set(["select", "confirm", "input", "editor", "ask", "form"]);

/**
 * @typedef {Object} OmpRpcOptions
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {string} [cwd]
 * @property {Record<string,string|undefined>} [env] - merged over `process.env`, unless `inheritEnv` is false.
 * @property {boolean} [inheritEnv] - false: the process gets `env` and nothing of this process's own environment (a sandboxed agent, which is given exactly what it may have).
 * @property {boolean} [ownGroup] - start omp as its own process group leader, so `close()` ends everything it started (a dev server, a watcher) and not only omp.
 * @property {import("node:child_process").ChildProcessWithoutNullStreams} [child] - an already spawned child (stdio piped) instead of a spawn config.
 * @property {(request: any) => Promise<object> | object} [onDialog] - answers an `extension_ui_request` that waits for one: `{ value }`, `{ confirmed }` or `{ cancelled: true }`. Without one, every dialog is cancelled.
 * @property {Record<string, number>} [timeouts] - per-command deadlines in ms, over the defaults.
 */

/**
 * Events: `event` (a session event frame: `agent_start`, `message_update`, `tool_execution_start`, ...); `frame` (every other frame that is
 * not a response: `notice`, `available_commands_update`, `session_settled`, ...); `stderr` (string line); `exit` `{ code, signal }`; `error` (spawn failure).
 */
export class OmpRpcClient extends EventEmitter {
  /** @param {OmpRpcOptions} options */
  constructor(options = {}) {
    super();
    this.onDialog = options.onDialog ?? null;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts ?? {}) };
    this.nextId = 1;
    /** @type {Map<string, { resolve: Function, reject: Function, command: string, timer: NodeJS.Timeout | null }>} */
    this.pending = new Map();
    /** Open prompts by command id, waiting for their `prompt_result`. */
    this.prompts = new Map();
    /** The `ready` frame: `{ supportedProtocolVersions, maxFrameBytes, ... }`. */
    this.readyFrame = null;
    this.protocolVersion = 1;
    this.exited = false;
    this.stderrTail = "";
    this.decoder = new FrameDecoder();
    this.buffer = "";
    this.readyWaiters = [];

    if (options.child) {
      this.child = options.child;
    } else {
      if (!options.command) throw new Error("OmpRpcClient: a command or a child is required");
      this.child = spawn(options.command, options.args ?? [], {
        cwd: options.cwd,
        env: options.inheritEnv === false ? { ...options.env } : options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: options.ownGroup === true,
      });
    }
    this.ownGroup = options.ownGroup === true && !options.child;
    this.pid = this.child.pid ?? null;

    this.child.on("error", (err) => {
      // A spawn failure (no such command, no such cwd) means no 'exit' will ever follow.
      this.exited = true;
      this.#failAll(new OmpRpcError(`could not start omp: ${err.message}`, { exited: true }));
      this.emit("error", err);
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.#failAll(new OmpRpcError(`omp exited (${signal ?? `code ${code}`})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-400)}` : ""}`, { exited: true }));
      this.emit("exit", { code, signal });
    });
    // A broken pipe on stdin (omp died between our write and its read) is the exit event's business, not an uncaught exception.
    this.child.stdin.on("error", () => {});
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.#onData(chunk));
    this.child.stderr.setEncoding("utf8");
    let errBuffer = "";
    this.child.stderr.on("data", (chunk) => {
      errBuffer += chunk;
      let at;
      while ((at = errBuffer.indexOf("\n")) !== -1) {
        const line = errBuffer.slice(0, at);
        errBuffer = errBuffer.slice(at + 1);
        this.stderrTail = `${this.stderrTail}${line}\n`.slice(-STDERR_KEEP);
        this.emit("stderr", line);
      }
    });
  }

  /**
   * Waits for the `ready` frame, then negotiates protocol v2 when omp offers it (a v1 server is driven as it is: its frames over 1 MiB are cut, which a run's log can bear).
   * @returns {Promise<{ protocolVersion: number, ready: any }>}
   */
  async start() {
    if (!this.readyFrame) {
      await new Promise((resolve, reject) => {
        if (this.exited) return reject(new OmpRpcError(`omp exited before it was ready${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`, { exited: true, command: "ready" }));
        const timer = setTimeout(() => {
          this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
          reject(new OmpRpcError(`ready: omp sent no ready frame in ${Math.round(this.timeouts.ready / 1000)}s${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`, { command: "ready", timedOut: true }));
        }, this.timeouts.ready);
        const waiter = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
        this.readyWaiters.push(waiter);
      });
    }
    if (this.readyFrame.supportedProtocolVersions?.includes(PROTOCOL_VERSION)) {
      await this.#request("negotiate_protocol", { protocolVersion: PROTOCOL_VERSION });
      this.protocolVersion = PROTOCOL_VERSION;
    }
    return { protocolVersion: this.protocolVersion, ready: this.readyFrame };
  }

  /**
   * Binds the process to the run's session directory: the newest session there is continued, or a fresh one is started. `resumed` says which.
   * @returns {Promise<{ cancelled: boolean, resumed: boolean, sessionId: string, sessionFile: string }>}
   */
  openSession(sessionDir) {
    return this.#request("open_session", { sessionDir });
  }

  /** Forwards only the session events named (and `delta` projections of message updates): the panel does not show the rest, and a full `message_update` carries the whole message each time. */
  setEventFilter(events, messageUpdates = "delta") {
    return this.#request("set_event_filter", { events, messageUpdates });
  }

  getState() {
    return this.#request("get_state", {});
  }

  getSessionStats() {
    return this.#request("get_session_stats", {});
  }

  /**
   * One user turn, resolved when omp says how it ended: `{ status: "completed" | "aborted" | "error", error?, agentInvoked, sessionSettled }`.
   * A command that fails (no model, no login) rejects with the reason.
   */
  async prompt(message) {
    const id = this.#newId();
    const result = new Promise((resolve) => this.prompts.set(id, resolve));
    try {
      const response = await this.#request("prompt", { message }, id);
      // A builtin command that finished locally has no `prompt_result`.
      if (response?.agentInvoked === false) {
        this.prompts.delete(id);
        return { status: "completed", agentInvoked: false, sessionSettled: true };
      }
    } catch (e) {
      this.prompts.delete(id);
      throw e;
    }
    return result;
  }

  /**
   * The sub-agent frames (`subagent_lifecycle`, `subagent_progress`, and with "events" every event of the sub-agent: `subagent_event`) are off until this is
   * asked for; they reach `frame`. `progress` is what a panel shows (who runs, what it is doing, its cost), `events` is the whole stream.
   * @param {"off" | "progress" | "events"} level
   */
  setSubagentSubscription(level) {
    return this.#request("set_subagent_subscription", { level });
  }

  /** The sub-agents omp lists as running or just ended (`RpcSubagentSnapshot`): `{ subagents }`. */
  getSubagents() {
    return this.#request("get_subagents", {});
  }

  /** The transcript of a sub-agent, still readable after it ended: `{ sessionFile, nextByte, messages, entries, reset }`. */
  getSubagentMessages(subagentId, fromByte) {
    return this.#request("get_subagent_messages", { subagentId, ...(fromByte === undefined ? {} : { fromByte }) });
  }

  /** Sends a message to one running sub-agent as its user. Resolves once it was accepted; rejects ("Subagent not running: <id>") when it is not running. */
  steerSubagent(subagentId, message) {
    return this.#request("steer_subagent", { subagentId, message });
  }

  /** Hard-stops one running sub-agent without ending the turn of the agent that started it: `{ cancelled }`, false for one that is not running (idempotent). */
  cancelSubagent(subagentId) {
    return this.#request("cancel_subagent", { subagentId });
  }

  /** A message to the agent that interrupts it at its next step: what a person says to an agent that is working. Resolves once omp queued it. */
  steer(message) {
    return this.#request("steer", { message });
  }

  /** A message that waits until the agent would otherwise stop: how a person's note reaches an agent that is idle. Resolves once omp queued it. */
  followUp(message) {
    return this.#request("follow_up", { message });
  }

  /** `abort`: stops the turn; its `prompt_result` then says `aborted`. */
  abort() {
    return this.#request("abort", {}).catch(() => {});
  }

  /** Ends omp: stdin closes (a clean exit), SIGTERM, then SIGKILL if it is still there after `graceMs`. With `ownGroup` the signals go to the whole process group, and a group whose leader already exited is still swept: what omp left running is not the run's to keep. */
  async close(graceMs = 3000) {
    const signal = (sig) => {
      try {
        if (this.ownGroup && this.pid) process.kill(-this.pid, sig);
        else this.child.kill(sig);
      } catch { /* already gone */ }
    };
    const gone = this.exited ? Promise.resolve() : new Promise((resolve) => this.child.once("exit", resolve));
    try { this.child.stdin.end(); } catch { /* already closed */ }
    signal("SIGTERM");
    const timer = setTimeout(() => signal("SIGKILL"), graceMs);
    await gone;
    // The leader is down; the group may not be.
    if (this.ownGroup) await new Promise((resolve) => setTimeout(resolve, 200));
    signal("SIGKILL");
    clearTimeout(timer);
  }

  // --- wire ----------------------------------------------------------------------------------

  #newId() {
    return `r${this.nextId++}`;
  }

  #write(message) {
    if (this.exited || this.child.stdin.destroyed) return;
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the exit event reports it */ }
  }

  #request(command, params, id = this.#newId()) {
    if (this.exited) return Promise.reject(new OmpRpcError("omp has exited", { exited: true, command }));
    return new Promise((resolve, reject) => {
      const ms = this.timeouts[command];
      const timer = ms
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new OmpRpcError(`${command}: no answer from omp in ${Math.round(ms / 1000)}s${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`, { command, timedOut: true }));
          }, ms)
        : null;
      this.pending.set(id, { resolve, reject, command, timer });
      this.#write({ id, type: command, ...params });
    });
  }

  #failAll(error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new OmpRpcError(error.message, { exited: true, command: p.command }));
      this.pending.delete(id);
    }
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(new OmpRpcError(error.message, { exited: true, command: "ready" }));
    // A turn that was running when omp went away ends with the process: the caller sees `exit` and decides.
    for (const [id, resolve] of this.prompts) {
      resolve({ status: "error", error: { message: error.message, retryable: false }, agentInvoked: true, sessionSettled: false, exited: true });
      this.prompts.delete(id);
    }
  }

  #onData(chunk) {
    this.buffer += chunk;
    let at;
    while ((at = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      this.#onLine(line);
    }
  }

  #onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame;
    try {
      frame = this.decoder.push(JSON.parse(trimmed));
    } catch {
      // A banner or a warning printed on stdout before the protocol starts, or a chunk sequence that broke: not a frame.
      this.emit("stderr", trimmed);
      return;
    }
    if (!frame) return;
    switch (frame.type) {
      case "ready":
        this.readyFrame = frame;
        for (const waiter of this.readyWaiters.splice(0)) waiter.resolve();
        return;
      case "response":
        return this.#onResponse(frame);
      case "prompt_result": {
        const resolve = this.prompts.get(frame.id);
        if (resolve) {
          this.prompts.delete(frame.id);
          resolve({ status: frame.status, error: frame.error ?? null, agentInvoked: frame.agentInvoked, sessionSettled: frame.sessionSettled });
        }
        return;
      }
      case "extension_ui_request":
        void this.#onDialog(frame);
        return;
      default:
        this.emit(EVENT_TYPES.has(frame.type) ? "event" : "frame", frame);
    }
  }

  #onResponse(frame) {
    const p = this.pending.get(frame.id);
    if (!p) return;
    this.pending.delete(frame.id);
    clearTimeout(p.timer);
    if (frame.success === false) p.reject(new OmpRpcError(`${p.command}: ${frame.error ?? "failed"}`, { command: p.command, code: frame.code }));
    else p.resolve(frame.data);
  }

  /** An `extension_ui_request`: a dialog is answered through `onDialog`, anything it throws (or no callback) is a refusal; a one-way method is not answered. */
  async #onDialog(request) {
    if (!DIALOGS.has(request.method)) {
      this.emit("frame", request);
      return;
    }
    let answer = CANCELLED;
    if (this.onDialog) {
      try {
        answer = (await this.onDialog(request)) ?? CANCELLED;
      } catch {
        // A policy that throws must never read as a yes.
        answer = CANCELLED;
      }
    }
    this.#write({ type: "extension_ui_response", id: request.id, ...answer });
  }
}

/** The session events (`AgentSessionEvent`) that reach `event`; frames of other kinds reach `frame`. */
const EVENT_TYPES = new Set([
  "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_stream_update", "tool_execution_end",
  "auto_compaction_start", "auto_compaction_end", "manual_compaction_start", "manual_compaction_end", "auto_retry_start", "auto_retry_end",
  "retry_fallback_applied", "retry_fallback_succeeded", "model_changed", "todo_reminder", "todo_auto_clear", "notice", "ttsr_triggered",
]);
