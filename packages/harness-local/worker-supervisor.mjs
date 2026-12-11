#!/usr/bin/env node
// The detached process that owns one worker's stdio (LOR-607). `startWorker` spawns it with
// `detached` and `unref`, exactly as `dispatch.mjs` spawns its materializer, so restarting
// `assistant-dispatch` (or the shell that started it) does not kill a worker: omp is a
// child of THIS process, not of the dispatch server.
//
// Everything it does is written down, in order, to the run's event log
// (`@assistant/harness/run-events.mjs` documents the lines):
//   1. start omp (`omp --mode rpc-ui`, LOR-1115) in the worktree, in a container of the worker image of its own (agent-container.mjs: never a child of this
//      process, never a binary of this machine), negotiate protocol v2, ask it to forward only the
//      events the panel shows (`set_event_filter`), bind it to the run's session (`open_session`) and send the brief with `prompt`; a run in plan mode first asks an omp of the same launch which model it picks
//      (`get_state`, no prompt) and starts the run's omp on that model, which plans and implements (`ompLaunch`, `planModel`, LOR-1117);
//   2. map each session event to a typed event (`rpc-events.mjs`);
//   3. answer what omp asks over the same stdio (`extension_ui_request`): each tool call its guard hook puts to the run's guards (`omp-gate-extension.mjs`,
//      `run-guards.mjs`: no push but the run's own branch, no credential path, no eval), and each approval prompt omp raises by the person's own settings
//      (`approval-prompt.mjs`; the mode, the commands and the folders that ask, `packages/core/approval.mjs`) as a question to the person through the GateBroker (the
//      tenant's allow / deny labels); a decline, a timeout or a broker that cannot be reached answers deny;
//   4. if omp's process dies, start a new one, reopen the same session and tell it to carry on (twice at most). A session that cannot be
//      reopened (a container that went away took it) ends the run rather than send the brief again to an agent that remembers nothing;
//   5. when the turn ends, record the stop reason, the final message (the report) and the usage
//      in `run.ended`, then run the finish command (`dispatch.mjs --internal-finish`).
//
// An omp that is not signed in refuses the first `prompt` with "No model selected ... /login" within a couple of seconds: that becomes a
// `needs-login` event and a run that ends with that stop reason and the sentence to fix it, never a hang.
//
//   5. show the person what the agent starts and asks while it works (LOR-1116, LOR-1117): the sub-agents it starts (`subagent` events, `subagent-events.mjs`), the plan it proposes in plan mode and
//      the form its `ask` tool puts, each a gate of the gate store the task panel answers (`plan` and `ask` kinds), and what the person writes to the agent or to a sub-agent or stops, which the head
//      leaves in the run's control file (`run-control.mjs`) and the supervisor carries out at once with omp's `steer`, `follow_up`, `steer_subagent` and `cancel_subagent`;
//
// `SIGTERM` aborts the turn (`abort`), waits briefly for omp to stop, and ends the run as `cancelled`.
//
// Usage: worker-supervisor.mjs <config.json>   (the config is deleted once it has been read)

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { OmpRpcClient, OmpRpcError } from "@assistant/omp-rpc";
import { exitCodeOf } from "@assistant/harness/run-events.mjs";
import { EventMapper, RPC_EVENTS, titleOf } from "./rpc-events.mjs";
import { removeStaged } from "./worker-skills.mjs";
import { NOT_SIGNED_IN_MESSAGE, ompLaunch, sessionModelRef } from "./harnesses.mjs";
import { containerLaunch } from "./agent-container.mjs";
import { startEgress } from "./egress-sidecar-container.mjs";
import { guardResearchToolCall, guardToolCall, kindOf, pushesBranch } from "./run-guards.mjs";
import { parseApprovalPrompt } from "./approval-prompt.mjs";
import { PERMISSION_TITLE_PREFIX } from "./omp-gate-extension.mjs";
import { mcpFiles } from "./omp-mcp.mjs";
import { chatStrings } from "../core/chat-strings.mjs";
import { agentConfigChanges, dropAgentConfigChanges } from "./agent-config-guard.mjs";
import { SubagentMapper, resultOf } from "./subagent-events.mjs";
import { NOTE_MAX, watchControl } from "./run-control.mjs";
import { formForGate, formText, formWantsSecret, parseAskResolution, parsePlanResolution } from "../core/gate-form.mjs";

// The labels when the config names none: the tenant's own wording arrives as `cfg.gateLabels`.
export const ALLOW_LABEL = "Yes, allow";
export const DENY_LABEL = "No";
export const PUSH_ANYWAY_LABEL = "Push it anyway";
export const DROP_CHANGES_LABEL = "Drop those changes";
const MAX_RESUMES = 2;
const CONTINUE_PROMPT =
  "The process you were running in ended unexpectedly and your session was reopened. Carry on exactly where you left off. If the work was already finished, say so in your final report.";

/** omp's `prompt_result.status` as the stop reason a run records (`run-events.mjs`): a turn that ended on its own is `end_turn`. */
const STOP_REASONS = { completed: "end_turn", aborted: "cancelled" };

/**
 * @typedef {Object} SupervisorConfig
 * @property {string} identifier
 * @property {string} cwd - the worktree.
 * @property {string} branch
 * @property {string} prompt - the brief; or `promptFile`, read at start.
 * @property {string} [promptFile]
 * @property {string} eventsFile
 * @property {Array<{ name: string, url: string, headers?: Record<string,string> }>} [mcpServers]
 * @property {{ command: string, args: string[] }} [finish]
 * @property {string} [observer] - module path, `create({ identifier, eventsFile }) -> { onEvent, flush }`.
 * @property {{ allow: string, deny: string, pushAnyway?: string, dropChanges?: string }} [gateLabels] - the owner's answers to a permission question (yes, no) and to the question about agent configuration a push would publish, in the tenant's language.
 * @property {string} [locale] - the tenant's default language: what the person's questions are worded in (the phrasebook's `worker`), English when absent.
 * @property {string} [gateBrokerModule] - module path exporting `gateBroker`.
 * @property {string} [userId] - the user the run is for (LOR-637): the stamp the permission question it opens takes.
 * @property {boolean} [plan] - plan mode (LOR-1117): omp starts in its read-only plan mode (`--plan-yolo`), and its `propose` call is held until the person approves the plan in the task panel.
 * @property {string} [controlFile] - the run's control file (`run-control.mjs`): what the head asks of the supervisor while the run works.
 * @property {"research"} [mode] - a research run: `cwd` is its scratch directory, not a worktree, and its permissions are `guardResearchToolCall`'s (allow or deny, never a question to the owner).
 * @property {{ mode: string, ask: string[], allow: string[], restrictedFolders: string[] }} [approval] - how the run's omp asks (`packages/core/approval.mjs`); the runner hands it to omp, which asks (the supervisor only answers its prompts).
 * @property {{ image: string, network: string, tenantId: string, sockets?: string, passEnv?: string[] }} container - the worker image the agent runs in, the network it is on and the environment it is given by name (`agent-container.mjs`). A run with none is refused: no agent starts outside a container.
 * @property {{ askTimeoutMinutes?: number, eventsMaxBytes?: number, ompGate?: string, approval?: { mode: string, ask: string[], allow: string[], restrictedFolders: string[] }, sessionDir?: string, ompContainerDir?: string, ompAgentConfig?: string, ompModelsFile?: string, ompMcpFile?: string, skills?: object }} [settings] - `ompGate`: the permission gate extension omp loads; `sessionDir`: where omp keeps the run's conversation, which a new omp process of the run reopens.
 */


/** The default of `dispatch.eventsMaxBytes`: the size one run's events file may reach before it stops growing. */
export const DEFAULT_EVENTS_MAX_BYTES = 8 * 1024 * 1024;

/** What is still written once the file reached its cap: how the run ended, what it was asked and what it used, and its answer. */
const keptAfterCap = (type, fields) => type === "run.ended" || type === "permission" || type === "usage" || type === "plan.proposed" || type === "ask" || type === "control.result" || (type === "message" && fields.final === true) || (type === "subagent" && fields.status !== "running");

/**
 * Appends typed events, one JSON line each, and hands each to the observer. The file is bounded as a whole: the
 * event that would take it past `maxBytes` is replaced by one `truncated` event, and after that only what
 * `keptAfterCap` names is written (the observer still sees everything). A dropped event does not take a `seq`, so the
 * file's sequence stays gapless.
 */
export function createEventWriter(file, observer = null, { now = () => new Date(), maxBytes = DEFAULT_EVENTS_MAX_BYTES } = {}) {
  let seq = 0;
  let bytes = 0;
  let truncated = false;
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    seq = text ? text.split("\n").filter(Boolean).length : 0;
    bytes = Buffer.byteLength(text);
    // A quote inside a JSON string is escaped, so this can only be the event.
    truncated = text.includes('"type":"truncated"');
  }
  const append = (event) => {
    const line = `${JSON.stringify(event)}\n`;
    try {
      appendFileSync(file, line);
    } catch {
      // A full disk must not end a run that is otherwise working.
    }
    bytes += Buffer.byteLength(line);
  };
  return {
    emit(type, fields = {}) {
      const kept = keptAfterCap(type, fields);
      const candidate = { seq: seq + 1, at: now().toISOString(), type, ...fields };
      if (!truncated && !kept && bytes + Buffer.byteLength(JSON.stringify(candidate)) + 1 > maxBytes) {
        truncated = true;
        append({ seq: ++seq, at: candidate.at, type: "truncated", maxBytes });
        candidate.seq = seq + 1;
      }
      let event = candidate;
      if (truncated && !kept) {
        event = { ...candidate, seq: null };
      } else {
        seq += 1;
        append(candidate);
      }
      try {
        observer?.onEvent(event);
      } catch {
        // an observer is a convenience; it never takes the run down
      }
      return event;
    },
  };
}

/**
 * The run's usage as it goes on `run.ended` and the run record: `inputTokens` is input NOT served from the cache,
 * `cachedTokens` the cache reads and `cachedWriteTokens` the cache writes, both on top of it; `costUsd` is null
 * unless the agent reported a cost; `model` is the model the agent said it runs. Whatever the agent did not
 * report is null, never 0.
 */
export function finalUsage(totals, reported, model) {
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cachedTokens: totals.cachedReadTokens,
    cachedWriteTokens: totals.cachedWriteTokens,
    totalTokens: totals.totalTokens,
    used: reported?.used ?? null,
    size: reported?.size ?? null,
    costUsd: reported?.costUsd ?? null,
    model: model ?? null,
  };
}


/**
 * Runs one worker to its end. Resolves with the `run.ended` event's fields.
 *
 * @param {SupervisorConfig} cfg
 * @param {{ Client?: typeof OmpRpcClient, gateBroker?: any, launch?: ReturnType<typeof ompLaunch>, wrap?: (launch: ReturnType<typeof ompLaunch>) => { command: string, args: string[], env?: Record<string,string> }, pollMs?: number, onClient?: (c: OmpRpcClient) => void }} [deps] - `wrap` replaces the container the agent is started in (the tests' stand-in omp is a process of the test).
 */
export async function runSupervisor(cfg, deps = {}) {
  const Client = deps.Client ?? OmpRpcClient;
  const settings = cfg.settings ?? {};
  const startedAt = Date.now();
  const home = homedir();

  let observer = null;
  if (cfg.observer) {
    try {
      observer = (await import(pathToFileURL(cfg.observer).href)).create({ identifier: cfg.identifier, eventsFile: cfg.eventsFile });
    } catch (e) {
      process.stderr.write(`observer ${cfg.observer} unavailable: ${e.message}\n`);
    }
  }
  const writer = createEventWriter(cfg.eventsFile, observer, { maxBytes: settings.eventsMaxBytes ?? DEFAULT_EVENTS_MAX_BYTES });
  writer.emit("supervisor.started", { pid: process.pid, sandbox: "container" });

  const prompt = cfg.prompt ?? readFileSync(cfg.promptFile, "utf8");
  const mapper = new EventMapper((type, fields) => writer.emit(type, fields), { cwd: cfg.cwd });
  // The sub-agents omp starts (LOR-1116): the result of one that ended is read from its own transcript.
  const subagents = new SubagentMapper((type, fields) => writer.emit(type, fields), {
    readResult: async (id) => (client && !client.exited ? resultOf(await client.getSubagentMessages(id)) : null),
  });

  let aborted = false;
  let client = null;
  let sessionId = null;
  let lastStats = null;
  let sessionModel = null;
  let outcome = null; // { stopReason, error? }
  const abort = () => {
    if (aborted) return;
    aborted = true;
    void client?.abort();
    // An agent that ignores the abort does not get to hold the run open.
    setTimeout(() => { void client?.close(); }, 15_000).unref();
  };
  const onSignal = () => abort();
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  // --- permission ---------------------------------------------------------------------------

  // A broker that cannot be loaded leaves every question unanswerable, which fails closed: a
  // permission that needs asking is refused, and the run still works inside its guards.
  let gateBroker = deps.gateBroker ?? null;
  if (!gateBroker && cfg.gateBrokerModule) {
    try {
      gateBroker = (await import(pathToFileURL(cfg.gateBrokerModule).href)).gateBroker ?? null;
    } catch (e) {
      process.stderr.write(`gate broker ${cfg.gateBrokerModule} unavailable: ${e.message}\n`);
    }
  }
  /** The branch the worktree is on, asked of git only when a push names none: the host reads the worktree the agent works in. */
  const currentBranch = () => {
    const out = spawnSync("git", ["-C", cfg.cwd, "symbolic-ref", "--short", "-q", "HEAD"], { encoding: "utf8", timeout: 5000 });
    return out.status === 0 ? out.stdout.trim() || null : null;
  };
  const guardContext = { worktree: cfg.cwd, branch: cfg.branch, currentBranch, home };
  /** The calls the guards let through that have not ended, by tool call id: what omp's prompt for a tool that shows no target (a read of a restricted folder) is about, when exactly one such call is waiting. */
  const inFlight = new Map();
  const words = chatStrings(cfg.locale).worker;
  const allowLabel = cfg.gateLabels?.allow ?? ALLOW_LABEL;
  const denyLabel = cfg.gateLabels?.deny ?? DENY_LABEL;
  const pushAnywayLabel = cfg.gateLabels?.pushAnyway ?? PUSH_ANYWAY_LABEL;
  const dropChangesLabel = cfg.gateLabels?.dropChanges ?? DROP_CHANGES_LABEL;
  const askTimeoutMs = (settings.askTimeoutMinutes ?? 30) * 60_000;
  const pollMs = deps.pollMs ?? 2000;

  /**
   * One question at a time. The run's record holds one open gate (`attachGate`), and the person answers one thing before the next: a permission, a plan and a form that arrive together (several
   * sub-agents ask at once) wait their turn instead of landing where the task panel cannot show them.
   */
  let gateTail = Promise.resolve();
  const oneAtATime = (job) => {
    const result = gateTail.then(job);
    gateTail = result.then(() => {}, () => {});
    return result;
  };
  /** The dialogs omp withdrew (`cancel`, its own timeout or the call being aborted): the question they stood for is closed, not left open for the person. */
  const closedDialogs = new Set();

  /**
   * Opens a gate through the broker and waits for it to be answered. Resolves `{ status: "answered", resolution }`, `{ status: "closed", why }` (nobody answered in time, the run was cancelled or omp
   * withdrew the dialog: the gate is closed as expired so the panel stops asking) or `{ status: "unavailable", why }` (no broker, or it would not make the gate). Fails closed on every way it can go wrong.
   */
  function waitOnGate({ kind = "gate", question, options = [], form = null, closed = () => false, onOpened }) {
    return oneAtATime(async () => {
      if (!gateBroker) return { status: "unavailable", why: "no gate broker to ask through" };
      if (aborted || closed()) return { status: "closed", why: aborted ? "the run was cancelled" : "the agent stopped waiting" };
      let gate;
      try {
        gate = await gateBroker.create({ runId: cfg.identifier, question, options, kind, ...(form ? { form } : {}), ...(cfg.userId ? { userId: cfg.userId } : {}) });
      } catch (e) {
        return { status: "unavailable", why: `could not open a question: ${String(e.message ?? e).slice(0, 120)}` };
      }
      if (gate?.enabled === false) return { status: "unavailable", why: `could not open a question: ${gate.reason}` };
      onOpened?.(gate.gateId);
      const deadline = Date.now() + askTimeoutMs;
      while (Date.now() < deadline && !aborted && !closed()) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        let listed;
        try {
          listed = await gateBroker.list({ gateId: gate.gateId });
        } catch {
          continue; // a broker that blinks is retried until the deadline
        }
        const g = listed?.gates?.find((x) => x.id === gate.gateId);
        if (g && g.status !== "pending") return { status: "answered", resolution: String(g.resolution ?? ""), gateId: gate.gateId };
      }
      try {
        await gateBroker.resolve({ gateId: gate.gateId, resolution: "expired: the agent stopped waiting" });
      } catch {
        // someone answered in the same instant: either way the question is closed
      }
      return { status: "closed", why: aborted ? "the run was cancelled" : closed() ? "the agent stopped waiting" : "no answer in time", gateId: gate.gateId };
    });
  }

  /** Waits for the owner's answer to a gate (by default yes or no). Fails closed on every way it can go wrong; `said` is the option they chose, when they did. */
  async function askOwner({ id, title, question, options = [allowLabel, denyLabel], meta = {}, closed }) {
    const got = await waitOnGate({ question, options, closed, onOpened: (gateId) => writer.emit("permission", { id, title, ...meta, status: "asked", gateId }) });
    if (got.status !== "answered") return { allowed: false, why: got.why };
    const said = got.resolution.trim();
    return said === allowLabel ? { allowed: true, said, why: "allowed by the owner" } : { allowed: false, said, why: said ? `declined by the owner: ${said.slice(0, 80)}` : "declined by the owner" };
  }

  /** The agent-configuration files a push of the run's branch could publish are the person's to say yes to, once for exactly that content (agent-config-guard.mjs). */
  const approvedConfig = new Set();
  async function guardPush({ id, title }) {
    // Read again after each answer: what the person said yes to is the content they were shown, and a file that changed while they decided is asked about afresh.
    for (let round = 0; round < 3; round++) {
      let found;
      try {
        found = agentConfigChanges(cfg.cwd, { branch: cfg.branch });
      } catch (e) {
        return { allowed: false, why: `the branch could not be read to check its agent configuration: ${String(e.message ?? e).slice(0, 120)}` };
      }
      if (found.files.length === 0 || approvedConfig.has(found.fingerprint)) return { allowed: true };
      const shown = found.files.slice(0, 8).join(", ") + (found.files.length > 8 ? ` and ${found.files.length - 8} more` : "");
      const question = words.configQuestion(found.files.slice(0, 8).join(", "), Math.max(0, found.files.length - 8));
      const gateTitle = words.configTitle;
      const answer = await askOwner({ id: `${id}:agent-config`, title: gateTitle, question, options: [pushAnywayLabel, dropChangesLabel] });
      const event = { id: `${id}:agent-config`, title: gateTitle, toolKind: "execute", category: "agent-config", decision: "ask", status: "answered" };
      if (answer.said === pushAnywayLabel) {
        approvedConfig.add(found.fingerprint);
        writer.emit("permission", { ...event, outcome: "allowed", reason: `pushed as it is, by the owner: ${shown}` });
      } else if (answer.said === dropChangesLabel) {
        try {
          const out = dropAgentConfigChanges(cfg.cwd, found);
          writer.emit("permission", { ...event, outcome: "allowed", reason: `dropped from the branch, by the owner: ${shown}${out.squashed ? ` (${out.squashed} commits became one)` : ""}` });
        } catch (e) {
          const why = `the agent configuration could not be dropped from the branch: ${String(e.message ?? e).slice(0, 120)}`;
          writer.emit("permission", { ...event, outcome: "rejected", reason: why });
          return { allowed: false, why };
        }
      } else {
        writer.emit("permission", { ...event, outcome: "rejected", reason: answer.why });
        return { allowed: false, why: answer.why };
      }
    }
    return { allowed: false, why: "the branch's agent configuration kept changing while it was asked about" };
  }

  /**
   * One tool call put to the run's guards (`GatePayload` of omp-gate-extension.mjs): the answer the extension takes: `allow`, or `deny: <why>`, which blocks the call and tells the model
   * why. Whether the person is asked is not decided here: that is omp's, by their settings, and its prompt reaches `approve`.
   */
  async function decide(payload, dialogClosed) {
    const call = { name: String(payload.tool ?? ""), input: payload.input };
    const id = String(payload.toolCallId ?? "");
    const kind = kindOf(call.name);
    const verdict = cfg.mode === "research" ? guardResearchToolCall(call, { worktree: cfg.cwd, home }) : guardToolCall(call, guardContext);
    const title = String(titleOf(call.name, call.input)).slice(0, 200);
    let why = verdict.reason;
    if (verdict.decision === "deny") {
      writer.emit("permission", { id, title, toolKind: kind === "eval" ? "execute" : kind, category: verdict.category, reason: verdict.reason, decision: "deny", status: "decided", outcome: "rejected" });
      return denial(why);
    }
    // LOR-731: whatever the person's settings say of a `git push`, what it would publish of the repository's agent configuration is asked first.
    if (cfg.mode !== "research" && pushesBranch(call)) {
      const guarded = await guardPush({ id, title });
      if (!guarded.allowed) return denial(guarded.why);
    }
    inFlight.set(id, { tool: call.name, title });
    return { value: "allow" };
  }

  /** The answer a call is refused with: omp's hook blocks the call and the model reads `why`. */
  const denial = (why, max = 300) => ({ value: `deny: ${String(why || "refused by the run's permission policy").replace(/\s+/g, " ").slice(0, max)}` });

  /**
   * Plan mode ends with the agent's `propose` call, which omp (`--plan-yolo`) would approve by itself. The call is held here instead (LOR-1117): the plan goes to the person in the task panel as a `plan`
   * gate, and the call is allowed only when they approve it. Their changes come back to the agent as the reason the call was blocked, and it goes on planning. The gate extension read the plan file the call names.
   */
  async function reviewPlan(payload, dialogClosed) {
    const id = String(payload.toolCallId ?? "");
    const input = payload.input && typeof payload.input === "object" ? payload.input : {};
    const title = String(payload.plan?.title ?? input.title ?? String(input.command ?? "").replace(/^\s*propose\s*/, "") ?? "plan").replace(/\s+/g, " ").trim().slice(0, 120) || "plan";
    const text = typeof payload.plan?.text === "string" && payload.plan.text.trim() ? payload.plan.text : null;
    const shown = text ?? "(the plan file could not be read: ask the agent to write it again)";
    const got = await waitOnGate({
      kind: "plan",
      question: words.planQuestion(title),
      form: { title, plan: shown },
      closed: dialogClosed,
      onOpened: (gateId) => writer.emit("plan.proposed", { id, title, status: "asked", gateId, text: shown.slice(0, 12_000) }),
    });
    if (got.status !== "answered") {
      writer.emit("plan.proposed", { id, title, status: got.status === "closed" ? "expired" : "cancelled" });
      return denial(`the person could not be asked about the plan (${got.why}): it is not approved. Plan mode stays on`);
    }
    const answer = parsePlanResolution(got.resolution);
    if (answer.action === "approve") {
      writer.emit("plan.proposed", { id, title, status: "approved" });
      return { value: "allow" };
    }
    if (answer.action === "refine") {
      writer.emit("plan.proposed", { id, title, status: "refine", feedback: answer.feedback });
      return denial(`The person read the plan and asks for changes before approving it: ${answer.feedback}\n\nRevise the plan file, then call propose again.`, 2500);
    }
    writer.emit("plan.proposed", { id, title, status: "expired" });
    return denial("nobody approved the plan: it is not approved. Plan mode stays on");
  }

  /**
   * The agent's `ask` tool puts one HTML `<form>` to its host (`form`). The person answers it in the task panel, through an `ask` gate: the form travels whole in the gate and the answer comes back as the
   * form's data. A form that asks for a secret is refused before it is shown. Anything that is not an answer (dismissed, nobody in time, no broker) is a cancelled dialog, which omp reads as no answer.
   */
  async function askPerson(request, dialogClosed) {
    const id = String(request.id ?? "");
    const html = typeof request.html === "string" ? request.html : "";
    const said = formText(html);
    const secret = formWantsSecret(html);
    if (secret) {
      writer.emit("ask", { id, status: "refused", text: said.slice(0, 2000), answers: `not shown: it asks for ${secret}, which is never asked in the task panel` });
      return { cancelled: true };
    }
    if (!said) return { cancelled: true };
    const got = await waitOnGate({
      kind: "ask",
      question: words.askQuestion(said.replace(/\s+/g, " ").slice(0, 300)),
      form: { html: formForGate(html) },
      closed: dialogClosed,
      onOpened: (gateId) => writer.emit("ask", { id, status: "asked", gateId, text: said.slice(0, 4000) }),
    });
    if (got.status !== "answered") {
      writer.emit("ask", { id, status: got.status === "closed" ? "expired" : "cancelled" });
      return { cancelled: true };
    }
    const answer = parseAskResolution(got.resolution);
    if (!answer.data) {
      writer.emit("ask", { id, status: "cancelled" });
      return { cancelled: true };
    }
    writer.emit("ask", { id, status: "answered", answers: Object.entries(answer.data).map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}`).join("\n").slice(0, 2000) });
    return { data: answer.data };
  }

  /**
   * omp's approval prompt (`approval-prompt.mjs`): a question to the person through the gate store, whose answer is one of omp's own labels. The person is offered a yes for this call, a yes
   * for the rest of the assignment where omp offers one (its session answer, or a folder or file grant of `always-ask-cached`), and a no; omp's across-sessions answers are not offered, since
   * what omp remembers goes with the run's container. Anything omp's prompt does not make clear, a timeout, a broker that cannot be reached and a run nobody can ask is `Deny`.
   */
  async function approve(request, prompt, dialogClosed) {
    const kind = kindOf(prompt.tool);
    const toolKind = kind === "eval" ? "execute" : kind;
    const id = `approve:${String(request.id ?? "")}`;
    // A prompt that shows no target (a read, in a restricted folder) or only the folder a grant would cover says which call it is when exactly one call of that tool is waiting; with more it says what omp says.
    const waiting = [...inFlight.values()].filter((call) => call.tool === prompt.tool);
    const target = (prompt.detail === "" || /^Folder: /.test(prompt.detail)) && waiting.length === 1 ? waiting[0].title : "";
    const shown = [target, prompt.detail].filter(Boolean).join("\n");
    const detail = shown.split("\n").map((line) => line.trimEnd()).join("\n").slice(0, 600);
    const title = (shown.split("\n").find((line) => line.trim() !== "") ?? prompt.tool).replace(/^Command:\s*/, "").slice(0, 200);
    const meta = { toolKind, category: `approval-${prompt.source}`, decision: "ask" };
    const { choices } = prompt;
    const why = { mode: words.approval.why.mode, pattern: words.approval.why.pattern(prompt.rule), restricted: words.approval.why.restricted(prompt.rule), critical: words.approval.why.critical, target: words.approval.why.target, other: words.approval.why.other(prompt.rule) }[prompt.source];
    const question = words.approval.question(words.approval.what[kind] ?? words.approval.what.other, why, detail || prompt.tool);
    // What the person may answer, in the tenant's words for yes and no, and what each is in omp's.
    const answers = new Map([[allowLabel, choices.once]]);
    if (choices.session) answers.set(words.approval.forSession, choices.session);
    if (choices.folder) answers.set(words.approval.forFolder(choices.folder.replace(/^Approve Directory: /, "")), choices.folder);
    if (choices.target) answers.set(words.approval.forFile, choices.target);
    answers.set(denyLabel, choices.deny);
    if (cfg.mode === "research") {
      writer.emit("permission", { id, title, ...meta, reason: "a research run has nobody to ask", status: "decided", outcome: "rejected" });
      return { value: choices.deny };
    }
    const answer = await askOwner({ id, title, question, options: [...answers.keys()], meta, closed: dialogClosed });
    const chosen = answers.get(answer.said ?? "");
    const allowed = chosen !== undefined && chosen !== choices.deny;
    writer.emit("permission", { id, title, ...meta, status: "answered", outcome: allowed ? "allowed" : "rejected", reason: allowed ? (answer.said === allowLabel ? "allowed by the owner" : `allowed by the owner: ${answer.said}`) : answer.why });
    return { value: allowed ? chosen : choices.deny };
  }

  /**
   * An `extension_ui_request` that waits for an answer: the guard hook's question is answered by `decide` (or, for a plan, `reviewPlan`), omp's own approval prompt (a `select`) by `approve`, the
   * agent's form by `askPerson`; any other dialog (a tool's own prompt) is cancelled, which every kind reads as a refusal. The three never share a route: whatever the person's approval mode, a plan
   * and a form are asked by their own gates, and the approval prompt is only ever the `select` omp words as `Allow tool: ...` (`approval-prompt.mjs`).
   */
  async function onDialog(request, gone = () => false) {
    // The question stands for a dialog of one omp process: when omp withdrew it, or that process ended, nobody is waiting for the answer any more.
    const dialogClosed = () => closedDialogs.has(request.id) || gone();
    try {
      if (request.method === "form") return await askPerson(request, dialogClosed);
      if (request.method === "select") {
        const prompt = parseApprovalPrompt(request);
        return prompt === null ? { cancelled: true } : await approve(request, prompt, dialogClosed);
      }
      if (request.method !== "input" || !String(request.title ?? "").startsWith(PERMISSION_TITLE_PREFIX)) return { cancelled: true };
      let payload;
      try {
        payload = JSON.parse(request.title.slice(PERMISSION_TITLE_PREFIX.length));
      } catch {
        return { value: "deny: the permission question could not be read" };
      }
      // `propose` is a tool of its own or, as omp mounts it, a `bash` call of that one command: the extension says which by reading the plan (`plan` is in the payload for both).
      if (cfg.plan === true && payload && typeof payload === "object" && "plan" in payload) return await reviewPlan(payload, dialogClosed);
      return await decide(payload, dialogClosed);
    } catch (e) {
      // A guard or a question that throws must never read as a yes.
      if (request.method === "form") return { cancelled: true };
      return request.method === "select" ? { value: "Deny" } : { value: `deny: the permission check failed (${String(e.message ?? e).slice(0, 120)})` };
    }
  }

  // --- what the person says to the agent while it works (LOR-1116, LOR-1117) ----------------------

  /** omp's way to take a note from a person: a message that interrupts the agent at its next step while it works, and one that waits for it to be idle when it is not (`docs/rpc.md`, "Steering"). */
  async function steerAgent(current, text) {
    const state = await current.getState().catch(() => null);
    if (state?.isStreaming === false) {
      await current.followUp(text);
      return "follow_up";
    }
    await current.steer(text);
    return "steer";
  }

  /** One request of the head, carried out at once and answered with a `control.result`: a note to the agent, a message to a sub-agent, stopping a sub-agent. A refusal says why, and the head falls back. */
  async function onControl(request) {
    const answer = (fields) => writer.emit("control.result", { reqId: request.reqId, action: String(request.type), ...fields });
    const current = client;
    if (outcome || !current || current.exited) return answer({ ok: false, error: "the agent is not running" });
    const text = typeof request.text === "string" ? request.text.trim().slice(0, NOTE_MAX) : "";
    try {
      if (request.type === "note") {
        if (!text) return answer({ ok: false, error: "a note needs text" });
        const via = await steerAgent(current, text);
        writer.emit("person", { id: String(request.noteId ?? request.reqId), to: "agent", text, via });
        return answer({ ok: true, via });
      }
      if (request.type === "subagent.steer" && typeof request.subagentId === "string") {
        if (!text) return answer({ ok: false, error: "a message needs text" });
        await current.steerSubagent(request.subagentId, text);
        writer.emit("person", { id: request.reqId, to: request.subagentId, text, via: "subagent" });
        return answer({ ok: true, via: "subagent" });
      }
      if (request.type === "subagent.cancel" && typeof request.subagentId === "string") {
        const stopped = await current.cancelSubagent(request.subagentId);
        return answer({ ok: true, cancelled: stopped?.cancelled === true });
      }
      return answer({ ok: false, error: "the supervisor does not know that request" });
    } catch (e) {
      return answer({ ok: false, error: String(e.message ?? e).slice(0, 200) });
    }
  }
  const control = cfg.controlFile ? watchControl(cfg.controlFile, onControl) : null;

  // --- the run ------------------------------------------------------------------------------

  const finishWith = (stopReason, error) => { outcome = { stopReason, error: error ?? null }; };

  // The MCP servers of the run, and only these: omp reads them from the `mcp.json` the runner staged (`omp-mcp.mjs`), whose headers name these variables.
  const mcp = mcpFiles(cfg.mcpServers);
  // LOR-1170: the run's way out. When the installation names a route-out network (`cfg.container.egress`), the agent's containers are on an internal network and the only thing with a route out is this run's own
  // egress sidecar (`egress-proxy.mjs`), which adds the run's leased keys to its requests for the hosts they name. It is started before anything that starts an agent and stopped when the run ends; a run whose
  // sidecar does not start is not started: it would have no way out, and a way out nothing guards is what this replaces.
  let egress = null;
  if (cfg.container?.egress && !deps.wrap) {
    try {
      egress = await (deps.startEgress ?? startEgress)({ container: cfg.container, identifier: cfg.identifier, env: process.env });
    } catch (e) {
      writer.emit("error", { message: e.message });
      finishWith("error", e.message);
    }
  }
  // The agent is not a child of this process but a container of its own (agent-container.mjs). A run with no container is refused, and nothing is started in its place.
  const spawnableOf = (of) => {
    if (!cfg.container && !deps.wrap) throw new Error("the run has no worker image to start the agent in (cfg.container)");
    return deps.wrap ? deps.wrap(of) : containerLaunch(of, { container: egress ? { ...cfg.container, egress: { ...cfg.container.egress, proxy: egress.proxy } } : cfg.container, cwd: cfg.cwd, identifier: cfg.identifier, skills: settings.skills, ompGate: settings.ompGate, ompDir: settings.ompContainerDir, research: cfg.mode === "research" });
  };
  /**
   * The model omp starts a session on for this run, asked of an omp started the way the run's is, without the plan flags and without the run's MCP servers, and stopped before it is given a prompt, so it
   * spends nothing. omp's own choice among the accounts it was given (the installation's roles when it names them, the pool's plans, its keys) is known only to omp and only once it runs, and
   * a run in plan mode has to name it: omp resolves the model that implements the plan before it starts (`ompLaunch`, `planModel`). Null when omp has no account to start on.
   */
  const askSessionModel = async () => {
    const spawnable = spawnableOf(ompLaunch({ ...settings, plan: false, ompMcpFile: undefined }));
    const probe = new Client({ command: spawnable.command, args: spawnable.args, cwd: cfg.cwd, env: spawnable.env, ownGroup: true });
    probe.on("error", () => {});
    try {
      await probe.start();
      return sessionModelRef(await probe.getState());
    } catch (e) {
      // An omp with no account to spend does not start (rpc-ui mode exits with "No default model selected. Use /login ..."): that is a person to sign in, not a failure of the run.
      if (e.authRequired) return null;
      throw new Error(`omp could not be asked which model it plans with: ${String(e.message ?? e).slice(0, 400)}`);
    } finally {
      await probe.close();
    }
  };
  let launch = deps.launch ?? null;
  try {
    if (!settings.sessionDir) throw new Error("the run has no session directory (settings.sessionDir)");
    if (!launch && !outcome) {
      const plan = cfg.plan === true && cfg.mode !== "research";
      const planModel = plan ? await askSessionModel() : undefined;
      if (aborted) {
        finishWith("cancelled");
      } else if (plan && !planModel) {
        writer.emit("needs-login", { message: NOT_SIGNED_IN_MESSAGE });
        finishWith("needs-login", NOT_SIGNED_IN_MESSAGE);
      } else {
        launch = ompLaunch({ ...settings, plan, planModel });
      }
    }
    if (launch) launch = { ...launch, env: { ...launch.env, ...mcp.env } };
  } catch (e) {
    writer.emit("error", { message: e.message });
    finishWith("error", e.message);
  }

  let nextPrompt = prompt;
  for (let attempt = 0; !outcome && attempt <= MAX_RESUMES; attempt++) {
    let spawnable;
    try {
      spawnable = spawnableOf(launch);
    } catch (e) {
      const message = `the agent's container could not be made: ${String(e.message ?? e).slice(0, 400)}`;
      writer.emit("error", { message });
      finishWith("error", message);
      break;
    }
    const current = new Client({
      command: spawnable.command,
      args: spawnable.args,
      cwd: cfg.cwd,
      env: spawnable.env,
      ownGroup: true,
      onDialog: (request) => onDialog(request, () => current.exited),
    });
    client = current;
    deps.onClient?.(current);
    // The context window in use and the cost so far are not in the events: they are read at the end of each turn, one request at a time.
    let polling = false;
    const pollUsage = () => {
      if (polling || current.exited) return;
      polling = true;
      current.getSessionStats().then((stats) => { lastStats = stats; mapper.reportUsage(stats); }).catch(() => {}).finally(() => { polling = false; });
    };
    current.on("event", (frame) => {
      if (frame.type === "tool_execution_end") inFlight.delete(frame.toolCallId);
      mapper.push(frame);
      if (frame.type === "turn_end") pollUsage();
    });
    // What is not a session event: the sub-agents (`subagent_lifecycle`, `subagent_progress`) and a dialog omp withdrew (`cancel`).
    current.on("frame", (frame) => {
      if (frame.type === "subagent_lifecycle" || frame.type === "subagent_progress") subagents.push(frame);
      else if (frame.type === "extension_ui_request" && frame.method === "cancel" && typeof frame.targetId === "string") closedDialogs.add(frame.targetId);
    });
    current.on("error", () => {}); // the pending request rejects with the reason
    try {
      await current.start();
      await current.setEventFilter([...RPC_EVENTS]);
      // Who runs, what each is doing, its cost and its end: not what each says (`events`), which would be the whole stream of every sub-agent.
      await current.setSubagentSubscription("progress").catch((e) => writer.emit("notice", { severity: "warning", title: "The sub-agents of this run are not shown", description: String(e.message ?? e).slice(0, 200) }));
      const opened = await current.openSession(settings.sessionDir);
      if (opened.cancelled) throw new OmpRpcError("omp did not open the run's session (an extension cancelled it)", { command: "open_session" });
      if (sessionId === null) {
        sessionId = opened.sessionId;
        const state = await current.getState().catch(() => null);
        sessionModel = state?.model?.id ?? null;
        writer.emit("run.started", { agent: { name: "omp", version: null }, sessionId, resumed: false });
      } else {
        // A new process in a place that lost the session (a container that went away) opens a fresh one: sending it the brief again would be a different run under this one's name.
        if (!opened.resumed || opened.sessionId !== sessionId) {
          const message = "omp's session could not be reopened after its process ended (its conversation went with the container), so the run cannot carry on";
          writer.emit("error", { message });
          finishWith("agent-exited", message);
          break;
        }
        writer.emit("agent.resumed", { via: "open_session", attempt });
      }
      if (aborted) { finishWith("cancelled"); break; }
      const result = await current.prompt(nextPrompt);
      if (result.exited) throw new OmpRpcError(result.error?.message ?? "omp exited", { exited: true });
      try { lastStats = await current.getSessionStats(); } catch { /* the usage so far stands */ }
      if (result.status === "error") {
        const message = String(result.error?.message ?? "the model request failed").slice(0, 600);
        writer.emit("error", { message });
        finishWith("error", message);
      } else {
        finishWith(STOP_REASONS[result.status] ?? "error");
      }
    } catch (e) {
      if (e.authRequired) {
        const message = NOT_SIGNED_IN_MESSAGE;
        writer.emit("needs-login", { message });
        finishWith("needs-login", message);
      } else if (aborted) {
        finishWith("cancelled");
      } else if (e.exited && sessionId && attempt < MAX_RESUMES) {
        writer.emit("agent.exited", { code: null, signal: null, stderr: String(current.stderrTail ?? "").slice(-300) });
        nextPrompt = CONTINUE_PROMPT;
        mapper.flushMessage(false);
        mapper.abandonTools("omp's process ended before this call did");
        await subagents.settle();
        subagents.abandon();
      } else {
        const message = String(e.message ?? e).slice(0, 600);
        writer.emit("error", { message });
        finishWith(e.exited ? "agent-exited" : "error", message);
      }
    } finally {
      await current.close();
    }
  }
  if (!outcome) finishWith("agent-exited", "the agent kept ending before the run did");
  await egress?.stop();

  // --- the end ------------------------------------------------------------------------------

  process.off("SIGTERM", onSignal);
  process.off("SIGINT", onSignal);
  const isTurnEnd = outcome.stopReason === "end_turn";
  control?.close();
  await subagents.settle();
  subagents.abandon();
  mapper.abandonTools("the run ended before this call did");
  mapper.flushMessage(isTurnEnd);
  if (lastStats) mapper.reportUsage(lastStats);
  mapper.flushUsage();
  const report = mapper.lastMessage ?? (isTurnEnd ? "(the worker produced no final message)" : null);
  const tokens = lastStats?.tokens;
  const totals = { inputTokens: tokens?.input ?? null, outputTokens: tokens?.output ?? null, totalTokens: tokens?.total ?? null, cachedReadTokens: tokens?.cacheRead ?? null, cachedWriteTokens: tokens?.cacheWrite ?? null };
  const usage = finalUsage(totals, mapper.usage, sessionModel);
  const ended = {
    ok: isTurnEnd,
    stopReason: outcome.stopReason,
    exitCode: exitCodeOf(outcome.stopReason),
    report,
    usage,
    durationMs: Date.now() - startedAt,
    ...(outcome.error ? { error: outcome.error } : {}),
  };
  writer.emit("run.ended", ended);
  // What the runner staged for this run (a settings overlay, the permission gate, a plugin directory of symlinks).
  for (const path of cfg.cleanup ?? []) removeStaged(path);
  await Promise.race([Promise.resolve(observer?.flush?.()).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 8000).unref())]);

  if (cfg.finish) {
    await new Promise((resolve) => {
      const child = spawn(cfg.finish.command, [...cfg.finish.args, String(ended.exitCode)], { stdio: "inherit" });
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 180_000);
      child.on("exit", () => { clearTimeout(timer); resolve(); });
      child.on("error", () => { clearTimeout(timer); resolve(); });
    });
  }
  return ended;
}


// --- CLI ------------------------------------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write("usage: worker-supervisor.mjs <config.json>\n");
    process.exit(2);
  }
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  // The config carries the worker's bearer token; it is read once and gone.
  try { unlinkSync(file); } catch { /* already gone */ }
  runSupervisor(cfg)
    .then(() => process.exit(0))
    .catch(async (e) => {
      // A supervisor bug must still end the run on the record and tell dispatch, or its slot
      // stays taken by a run nothing is working on.
      process.stderr.write(`supervisor failed: ${String(e.stack ?? e)}\n`);
      const message = `the supervisor failed: ${String(e.message ?? e).slice(0, 300)}`;
      createEventWriter(cfg.eventsFile).emit("run.ended", { ok: false, stopReason: "error", exitCode: 1, report: null, usage: null, durationMs: 0, error: message });
      if (cfg.finish) spawnSync(cfg.finish.command, [...cfg.finish.args, "1"], { stdio: "inherit", timeout: 180_000 });
      process.exit(1);
    });
}
