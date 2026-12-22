// The client for omp's RPC mode (`omp --mode rpc --no-ui`, protocol v2): one JSON object per line on the process's stdin and stdout (not JSON-RPC).
//
// What a run needs and nothing else: `ready` and `negotiate_protocol`, `open_session` (a run's session directory and id, so a killed run reopens its conversation),
// `set_event_filter`, host tools executed here (`set_host_tools`), `prompt` (ended by its `prompt_result`), `abort`, `steer`, `follow_up`, `get_state`, `get_session_stats`.
// Two behaviours differ from a UI client on purpose:
//   - a dialog is answered cancelled, never ignored: ignoring it leaves a tool call waiting for ever, and a cancelled dialog reads as a refusal;
//   - every command but a turn has a deadline, so an omp that never answers becomes an error instead of a hung run.
// A frame of a kind this client does not know is passed on as it is (`frame`), so a newer omp that says more does not break a run.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export const PROTOCOL_VERSION = 2;

/** The session events the runner understands, the list `set_event_filter` is given: an omp that adds a kind cannot send it to a run. */
export const EVENT_KINDS = Object.freeze([
  "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_end",
  "notice", "queue_update", "todo_reminder", "auto_retry_start", "auto_retry_end", "auto_compaction_start", "auto_compaction_end", "model_changed", "thinking_level_changed",
]);

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const CHUNK_PAYLOAD_BYTES = 256 * 1024;

/** Last bytes of stderr kept for an error message: enough for a "please log in" line. */
const STDERR_KEEP = 4000;

/** Deadlines in ms. A turn (`prompt_result`) has none: it is as long as the work is, and the caller aborts it. */
const DEFAULT_TIMEOUTS = {
  ready: 120_000, negotiate_protocol: 30_000, open_session: 120_000, set_event_filter: 30_000, set_host_tools: 30_000,
  get_state: 30_000, get_session_stats: 30_000, get_available_commands: 30_000, prompt: 60_000, abort: 30_000, steer: 30_000, follow_up: 30_000,
  // How long after omp exited its output is still read, for a process it left holding the pipe.
  drain: 5000,
};

/**
 * The words of a turn as data. A card's text comes from other people, and omp reads two things into a prompt, a steer and a follow-up: an `@path` mention, whose file it
 * puts into the message with no tool call, and a leading `/`, which runs a command. A zero-width space before either leaves the words as they read and omp nothing to
 * find. An `@` after a letter or a digit (an address, `package@1.2`) is left alone.
 */
const asData = (text) => text.replace(/(?<![A-Za-z0-9])@/g, "\u200B@").replace(/^(?=\s*\/)/, "\u200B");

/** A failed command, or the process going away under one. */
export class OmpRpcError extends Error {
  constructor(message, { command = null, exited = false, timedOut = false } = {}) {
    super(message);
    this.name = "OmpRpcError";
    this.command = command;
    this.exited = exited;
    this.timedOut = timedOut;
  }

  /** omp words a missing login as "No default model selected. Use /login ..." or "No API key found for <provider>". */
  get authRequired() {
    return /auth(entication)?[ _-]?required|not (logged|signed) in|please (log ?in|sign ?in)|invalid api key|unauthori[sz]ed|\/login|no api key found|no (default )?model selected/i.test(this.message);
  }
}

/** Rebuilds the logical frames of a v2 stream: a plain object is itself, `rpc_chunk`s are joined, anything out of order is an error. */
export class FrameDecoder {
  #pending = null;

  /** @returns the whole frame, or undefined while a chunk sequence is incomplete. */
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

/** Dialog methods that wait for an `extension_ui_response`; the other methods of `extension_ui_request` are one-way. */
const DIALOGS = new Set(["select", "confirm", "input", "editor", "ask", "form"]);

/**
 * Events: `frame` (every frame from omp that is not a response), `sent` (every object written to omp), `received` (every whole frame read, responses included),
 * `stderr` (a line), `exit` `{ code, signal }`.
 */
export class OmpRpcClient extends EventEmitter {
  #child;
  #pending = new Map();
  #prompts = new Map();
  #hostTools = new Map();
  #hostCalls = new Map();
  #decoder = new FrameDecoder();
  #timeouts;
  #nextId = 1;
  #cleanup;
  #readyWaiters = [];
  #stderr = "";

  /**
   * omp is started in a process group of its own with exactly `env` and nothing of this process's environment, so no provider key of the machine reaches a run.
   * @param {{ command: string, args?: string[], cwd?: string, env: Record<string, string>, timeouts?: Record<string, number>, cleanup?: () => Promise<void> }} options
   *   `cleanup` removes what outlives the process (its container), once it is gone.
   */
  constructor({ command, args = [], cwd, env, timeouts = {}, cleanup }) {
    super();
    this.#cleanup = cleanup;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
    this.readyFrame = null;
    this.exited = false;
    this.#child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.pid = this.#child.pid ?? null;
    this.#child.on("error", (error) => this.#onGone(`could not start omp: ${error.message}`, { code: null, signal: null }));
    // `close` and not `exit`: the process is gone once what it last said has been read. A process omp left behind can hold the pipe open, so it is waited for only so long.
    this.#child.on("close", (code, signal) => this.#onGone(`omp exited (${signal ?? `code ${code}`})${this.#stderr ? `: ${this.#stderr.trim().slice(-400)}` : ""}`, { code, signal }));
    this.#child.on("exit", () => {
      const timer = setTimeout(() => {
        this.#child.stdout.destroy();
        this.#child.stderr.destroy();
      }, this.#timeouts.drain);
      this.#child.once("close", () => clearTimeout(timer));
    });
    // A broken pipe on stdin (omp died between our write and its read) is the exit's business.
    this.#child.stdin.on("error", () => {});
    this.#lines(this.#child.stdout, (line) => this.#onLine(line));
    this.#lines(this.#child.stderr, (line) => this.#onStderr(line));
  }

  /** Waits for `ready` and negotiates protocol v2 when omp offers it. */
  async start() {
    if (!this.readyFrame) {
      await new Promise((resolve, reject) => {
        if (this.exited) return reject(new OmpRpcError(`omp exited before it was ready${this.#tail()}`, { exited: true, command: "ready" }));
        const timer = setTimeout(() => reject(new OmpRpcError(`ready: omp sent no ready frame in ${Math.round(this.#timeouts.ready / 1000)}s${this.#tail()}`, { command: "ready", timedOut: true })), this.#timeouts.ready);
        this.#readyWaiters.push((error) => {
          clearTimeout(timer);
          error ? reject(error) : resolve();
        });
      });
    }
    let protocolVersion = 1;
    if (this.readyFrame.supportedProtocolVersions?.includes(PROTOCOL_VERSION)) {
      await this.#request("negotiate_protocol", { protocolVersion: PROTOCOL_VERSION });
      protocolVersion = PROTOCOL_VERSION;
    }
    return { protocolVersion, ready: this.readyFrame };
  }

  /** Binds the process to the run's session: an existing session of that id in the directory is continued (`resumed: true`), otherwise a fresh one is started. */
  openSession(sessionDir, sessionId) {
    return this.#request("open_session", { sessionDir, sessionId });
  }

  setEventFilter(events = EVENT_KINDS, messageUpdates = "delta") {
    return this.#request("set_event_filter", { events, messageUpdates });
  }

  /**
   * The tools the runner executes itself. Each is `{ name, description, parameters, execute(arguments, { toolCallId, signal }) -> string }`; `loadMode` "essential" makes it a
   * tool of its own in the model's list rather than a shell command. A tool that throws answers the model with its message as an error.
   */
  setHostTools(tools) {
    this.#hostTools = new Map(tools.map((tool) => [tool.name, tool.execute]));
    return this.#request("set_host_tools", { tools: tools.map(({ execute, ...definition }) => ({ label: definition.name, loadMode: "essential", ...definition })) });
  }

  getState() {
    return this.#request("get_state");
  }

  getSessionStats() {
    return this.#request("get_session_stats");
  }

  /** The names of the slash commands the process has, its extensions' included. */
  async getCommandNames() {
    const { commands } = await this.#request("get_available_commands");
    return commands.map((command) => command.name);
  }

  /**
   * One user turn, resolved with how it ended: `{ status: "completed" | "aborted" | "error", error?, agentInvoked, sessionSettled }`. The command's own response only says omp
   * took it. A command that fails (no model, no login) rejects.
   */
  async prompt(text) {
    const message = asData(text);
    const id = `r${this.#nextId++}`;
    const result = new Promise((resolve) => this.#prompts.set(id, resolve));
    try {
      const response = await this.#request("prompt", { message }, id);
      // A builtin command that finished locally has no `prompt_result`.
      if (response?.agentInvoked === false) {
        this.#prompts.delete(id);
        return { status: "completed", agentInvoked: false, sessionSettled: true };
      }
    } catch (error) {
      this.#prompts.delete(id);
      throw error;
    }
    return result;
  }

  /** Interrupts the agent at its next step. Resolves once omp queued it. */
  steer(text) {
    return this.#request("steer", { message: asData(text) });
  }

  /** Waits until the agent would otherwise stop. Resolves once omp queued it. */
  followUp(text) {
    return this.#request("follow_up", { message: asData(text) });
  }

  /** Stops the turn; its `prompt_result` then says `aborted`. */
  abort() {
    return this.#request("abort");
  }

  /** SIGKILL to the whole process group: omp and everything it started. */
  kill() {
    this.#signal("SIGKILL");
    return this.#gone();
  }

  /** Ends omp: stdin closes (a clean exit), then SIGTERM to the group, then SIGKILL after `graceMs`. What omp left running is not the run's to keep. */
  async close(graceMs = 10_000) {
    this.#child.stdin.end();
    const term = setTimeout(() => this.#signal("SIGTERM"), graceMs);
    const kill = setTimeout(() => this.#signal("SIGKILL"), graceMs * 2);
    const exit = await this.#gone();
    clearTimeout(term);
    clearTimeout(kill);
    this.#signal("SIGKILL");
    await this.#cleanup?.();
    return exit;
  }

  #gone() {
    if (this.exited) return Promise.resolve(this.exit);
    return new Promise((resolve) => this.once("exit", resolve));
  }

  #signal(signal) {
    if (!this.pid) return;
    try {
      process.kill(-this.pid, signal);
    } catch {
      // the group is gone
    }
  }

  #lines(stream, onLine) {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        onLine(line);
      }
    });
  }

  #onStderr(line) {
    this.#stderr = `${this.#stderr}${line}\n`.slice(-STDERR_KEEP);
    this.emit("stderr", line);
  }

  #tail() {
    return this.#stderr ? `: ${this.#stderr.trim().slice(-300)}` : "";
  }

  #onLine(line) {
    if (!line.trim()) return;
    let frame;
    try {
      frame = this.#decoder.push(JSON.parse(line));
    } catch {
      // A banner printed on stdout before the protocol starts, or a chunk sequence that broke: not a frame.
      this.#onStderr(line);
      return;
    }
    if (!frame) return;
    this.emit("received", frame);
    if (frame.type === "response") return this.#onResponse(frame);
    if (frame.type === "ready") {
      this.readyFrame = frame;
      for (const done of this.#readyWaiters.splice(0)) done();
    } else if (frame.type === "prompt_result") {
      this.#prompts.get(frame.id)?.({ status: frame.status, error: frame.error ?? null, agentInvoked: frame.agentInvoked, sessionSettled: frame.sessionSettled });
      this.#prompts.delete(frame.id);
    } else if (frame.type === "host_tool_call") {
      void this.#runHostTool(frame);
    } else if (frame.type === "host_tool_cancel") {
      this.#hostCalls.get(frame.targetId)?.abort();
    } else if (frame.type === "extension_ui_request" && DIALOGS.has(frame.method)) {
      this.#write({ type: "extension_ui_response", id: frame.id, cancelled: true });
    }
    this.emit("frame", frame);
  }

  async #runHostTool({ id, toolCallId, toolName, arguments: input }) {
    const controller = new AbortController();
    this.#hostCalls.set(id, controller);
    let text;
    let isError = false;
    try {
      const execute = this.#hostTools.get(toolName);
      if (!execute) throw new Error(`the runner has no tool ${toolName}`);
      text = await execute(input, { toolCallId, signal: controller.signal });
    } catch (error) {
      text = String(error?.message ?? error).slice(0, 500);
      isError = true;
    }
    this.#hostCalls.delete(id);
    this.#write({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] }, ...(isError ? { isError } : {}) });
  }

  #onResponse(frame) {
    const pending = this.#pending.get(frame.id);
    if (!pending) return;
    this.#pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.success === false) pending.reject(new OmpRpcError(`${pending.command}: ${frame.error ?? "failed"}`, { command: pending.command }));
    else pending.resolve(frame.data);
  }

  #write(message) {
    if (this.exited || this.#child.stdin.destroyed) return;
    this.emit("sent", message);
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #request(command, params, id = `r${this.#nextId++}`) {
    if (this.exited) return Promise.reject(new OmpRpcError("omp has exited", { exited: true, command }));
    return new Promise((resolve, reject) => {
      const ms = this.#timeouts[command];
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new OmpRpcError(`${command}: no answer from omp in ${Math.round(ms / 1000)}s${this.#tail()}`, { command, timedOut: true }));
      }, ms);
      this.#pending.set(id, { resolve, reject, command, timer });
      this.#write({ id, type: command, ...params });
    });
  }

  #onGone(message, exit) {
    if (this.exited) return;
    this.exited = true;
    this.exit = exit;
    for (const { reject, command, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new OmpRpcError(message, { exited: true, command }));
    }
    this.#pending.clear();
    for (const done of this.#readyWaiters.splice(0)) done(new OmpRpcError(message, { exited: true, command: "ready" }));
    // A turn that was running ends with the process: the caller sees an error and decides.
    for (const resolve of this.#prompts.values()) resolve({ status: "error", error: { message, retryable: false }, agentInvoked: true, sessionSettled: false, exited: true });
    this.#prompts.clear();
    for (const controller of this.#hostCalls.values()) controller.abort();
    this.emit("exit", exit);
  }
}
