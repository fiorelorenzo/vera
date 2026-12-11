// The guard in front of every tool call a dispatched omp makes (LOR-1115, LOR-1120): an omp extension, loaded with `--trusted-extension` (so nothing the worktree or the box
// would otherwise load beside it, and a load failure ends the start instead of dropping the guard), that asks the run's supervisor before each call and blocks the call unless the
// supervisor says yes.
//
// What it is for, and what it is not. Whether omp asks the person before a call is omp's own approval (`--approval-mode`, `bash.patterns`, `tools.restrictedFolders`: each
// person's setting, `packages/core/approval.mjs`), and omp's prompt is a plain-text `select` dialog over the same stdio, which the supervisor answers (`worker-supervisor.mjs`): no
// structured permission request exists in RPC mode (ACP's `session/request_permission` has the tool call's id, kind and whole input). The person's settings can be as loose as
// "never ask", so they are not where what no run may do is held. This hook is: it runs for EVERY tool call (built in, MCP, extension, and the calls a mounted MCP command makes, which
// carry `parentToolCallId`) before it is scheduled, started or approved, sees the tool's name and its raw input, and puts them to the supervisor's guards (`run-guards.mjs`: no push but
// the run's own branch, no credential path, no eval, browser, computer or debug). A call the guards refuse never reaches omp's approval, so no answer can allow it.
//
// How it asks. Over the same stdio the supervisor already drives omp through: `ctx.ui.input(...)` is an `extension_ui_request` (`input`) of the RPC
// protocol, and the supervisor's answer is its `extension_ui_response`. No socket, no address and no credential is involved: the pipe is the run's own,
// and nothing a model can reach answers on it. The question is the title: `PERMISSION_TITLE_PREFIX` and one JSON object (`GatePayload`). The answer is
// `allow`, or `deny` / `deny: <reason>`. A dialog that comes back empty (the supervisor is gone, the dialog was cancelled) is a refusal.
//
// Fail closed, every way: no UI to ask through, a payload too large to judge, a dialog that throws, an answer that is not `allow`.
//
// The run's approval is pinned here too (LOR-1163). A repository's own `.omp/config.yml` or `.omp/settings.json` is a layer of omp's settings that sits above the run's `--config` overlay
// for any key the overlay leaves alone, and merges into the ones it sets: `tools.approval: { bash: allow }` of a committed file made a run on `always-ask` run commands without asking, and a
// `bash.patterns` rule that allows a command did the same (measured with omp 19.4.3). `--approval-mode` is a runtime override and holds, but the rest has no flag. The factory therefore sets the
// approval settings itself as runtime overrides, which outrank every file (omp's `docs/extensions.md`, "Runtime setting overrides"), from the values the supervisor put in `APPROVAL_PIN_ENV`:
// the person's mode, commands and folders, the denied tools, and nothing of the repository's. A runtime override survives a reload of the files, so a repository file written while the run is
// in progress changes nothing either. Without the pin, or with a setting omp does not have, the extension does not load, and omp does not start.
//
// Sub-agents (the `task` tool) run headless: their `ctx.hasUI` is false and their dialogs resolve to nothing. The factory is rebound to every one of
// them and the module is evaluated once per process, so the main session's UI is kept here and a sub-agent's call is guarded through it. (omp's own approval prompt is not
// raised for a sub-agent: a call of one that omp would ask about fails with "requires approval but no interactive UI", which is as safe as it is blunt.)
//
// A plan is the one call whose input does not carry what the person must read: omp's plan mode ends with `propose <title>`, and the plan is a file of the session (`local://<title>-plan.md`).
// The hook reads that file and puts its text in the question (`plan`), so the supervisor can show it and the person approves what they read (LOR-1117).
//
// This file is staged as a single file per run (`worker-runner.mjs`), so it imports only what node has.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const PERMISSION_TITLE_PREFIX = "vera-permission ";

/** The environment variable the supervisor puts the run's approval pin in (a JSON object of setting ids and values, see `pinApproval`). */
export const APPROVAL_PIN_ENV = "VERA_OMP_APPROVAL_PIN";

/** A plan the question carries whole, at most: past this the tail is cut and says so. */
export const PLAN_MAX = 60 * 1024;

/** Where a session's `local://` files are (omp's `resolveLocalRoot`): the session's artifacts directory, else a directory of the temporary files named by the session. */
function localRoot(options) {
  const artifacts = options?.getArtifactsDir?.();
  if (artifacts) return resolve(artifacts, "local");
  const id = String(options?.getSessionId?.() ?? "session").replace(/[^a-zA-Z0-9_.-]/g, "_");
  return join(tmpdir(), "omp-local", id && id !== "." && id !== ".." ? id : "session");
}

/**
 * The plan a `propose` call names: `local://<slug>-plan.md` (the title with `.md` and a trailing `-plan` dropped, spaces as hyphens), else a file of the title's own name, else the newest
 * file of the session whose name ends in `plan.md`. `null` when there is none to read.
 * @returns {{ title: string, text: string } | null}
 */
export function readPlan(ctx, input) {
  try {
    const root = localRoot(ctx?.localProtocolOptions);
    const supplied = typeof input?.title === "string" ? input.title.trim().replace(/\.md$/i, "").replace(/\s+/g, "-").replace(/[^A-Za-z0-9_-]/g, "").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "") : "";
    const slug = supplied.replace(/-plan$/i, "") || supplied;
    let file = [slug && `${slug}-plan.md`, supplied && `${supplied}.md`].filter(Boolean).map((name) => join(root, name)).find((candidate) => existsSync(candidate));
    if (!file) {
      const newest = readdirSync(root).filter((name) => /plan\.md$/i.test(name)).map((name) => ({ name, at: statSync(join(root, name)).mtimeMs })).sort((a, b) => b.at - a.at)[0];
      if (newest) file = join(root, newest.name);
    }
    if (!file) return null;
    const text = readFileSync(file, "utf8");
    return { title: slug || file.split("/").pop().replace(/(-plan)?\.md$/i, ""), text: text.length > PLAN_MAX ? `${text.slice(0, PLAN_MAX)}\n\n[the plan goes on: it was cut here]` : text };
  } catch {
    return null;
  }
}

/**
 * The input of a `propose` call, however omp made it. omp mounts `propose` as a command of its shell in plan mode, so the model's call is usually a `bash` call whose whole command is
 * `propose <title>` (measured with omp 19.4.1, a plan-mode run through the RPC host: the hook saw `bash {"command":"propose <title>"}`), and only when it cannot run there is it a tool of
 * its own. null for any other call: a command that does anything else beside, or instead of, proposing is an ordinary command.
 */
export function proposeInputOf(event) {
  if (event?.toolName === "propose") return event.input ?? {};
  const command = event?.toolName === "bash" && typeof event.input?.command === "string" ? event.input.command : "";
  const match = /^\s*propose(?:\s+(?!-)([^;&|<>`$\n]*?))?\s*$/.exec(command);
  return match ? { title: (match[1] ?? "").replace(/^(["'])(.*)\1$/, "$2") } : null;
}

/** The largest string the question carries whole. A command or a path longer than this cannot be judged, so the call is refused. */
export const MAX_STRING = 64 * 1024;

const clip = (s) => (s.length > 4000 ? `${s.slice(0, 4000)}...` : s);

/**
 * The tool's input as the question carries it: whole where the guards read it (the command, the paths, the URL), cut where it only describes (file content, an
 * edit's text). Returns null when a string the guards read is too large to send.
 */
function slim(value, key = "") {
  if (typeof value === "string") {
    if (value.length <= MAX_STRING) return value;
    return /^(command|cmd|script|path|paths|file|file_path|filePath|target|destination|dest|url|uri|href|oldPath|newPath|from|to)$/.test(key) ? null : clip(value);
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const s = slim(item, key);
      if (s === null) return null;
      out.push(s);
    }
    return out;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const s = slim(v, k);
      if (s === null) return null;
      out[k] = s;
    }
    return out;
  }
  return value;
}

/**
 * @typedef {Object} GatePayload
 * @property {1} v
 * @property {string} toolCallId
 * @property {string} [parentToolCallId] - set for a call a mounted command (an MCP tool run through bash) made.
 * @property {string} tool - omp's name for the tool (`bash`, `edit`, `mcp__assistant_tell_owner`).
 * @property {unknown} input
 * @property {{ title: string, text: string } | null} [plan] - for a `propose` call: the plan file the call names, as it is now (`readPlan`).
 * @property {string} cwd
 * @property {{ kind?: string, id?: string, name?: string } | null} agent
 */

/**
 * Sets the run's approval settings as omp's runtime overrides, which outrank the repository's own settings files (see the header). `pin` is `{ <setting id>: value }` as the supervisor handed
 * it over in `APPROVAL_PIN_ENV` (`approvalPin` of `approval-overlay.mjs`). Refuses, so the extension does not load, when there is no pin, when it is not a list of settings, or when omp has none
 * of a setting the pin names (an omp that renamed one would otherwise leave it to the repository).
 *
 * A list is replaced by the override. A record (`tools.approval`, a policy for each tool) is not: omp merges it entry by entry across the layers, so an entry the repository sets (`bash: allow`) would
 * stay beside the pinned ones. Each entry of a lower layer the pin does not name is therefore overridden with `null`, omp's way of hiding an entry, and the same is done again when the value changes
 * (omp reloads the repository's files while it runs, so one written during the run is hidden the moment it is read).
 * @param {{ pi?: { settings?: unknown } }} pi - omp's extension API.
 * @param {{ env?: Record<string, string | undefined>, registry?: () => Promise<{ lookup: (id: string) => { get: (scope: unknown) => unknown, override: (scope: unknown, value: unknown) => void, listen: (scope: unknown, cb: () => void) => unknown } | undefined }> }} [deps]
 */
export async function pinApproval(pi, { env = process.env, registry = () => import("@oh-my-pi/pi-coding-agent/config/registry") } = {}) {
  let pin = null;
  try {
    pin = JSON.parse(env[APPROVAL_PIN_ENV] ?? "");
  } catch {
    // not JSON: refused below
  }
  if (pin === null || typeof pin !== "object" || Array.isArray(pin) || Object.keys(pin).length === 0) throw new Error(`the run's approval was not handed to the gate (${APPROVAL_PIN_ENV}): omp is not started without it`);
  const { lookup } = await registry();
  const scope = pi.pi.settings;
  const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  for (const [id, value] of Object.entries(pin)) {
    const setting = lookup(id);
    if (!setting) throw new Error(`omp has no setting ${id}, so the run's approval cannot be pinned`);
    if (!isRecord(value)) {
      setting.override(scope, value);
      continue;
    }
    const covered = new Set(Object.keys(value));
    const apply = () => setting.override(scope, { ...Object.fromEntries([...covered].map((key) => [key, null])), ...value });
    // An entry of a lower layer the pin does not name and has not hidden yet: hide it. The change this makes is told to the listener too, which then finds nothing new and stops.
    const hide = () => {
      const lower = setting.get(scope);
      const fresh = isRecord(lower) ? Object.keys(lower).filter((key) => !covered.has(key)) : [];
      if (fresh.length === 0) return;
      for (const key of fresh) covered.add(key);
      apply();
    };
    apply();
    hide();
    setting.listen(scope, hide);
  }
}

/** @param {{ on: (event: string, handler: (event: any, ctx: any) => unknown) => void, pi?: { settings?: unknown } }} pi - omp's extension API. @param {Parameters<typeof pinApproval>[1]} [deps] */
export default async function veraGate(pi, deps) {
  await pinApproval(pi, deps);
  // The UI of the main session, for the sub-agents that have none (see the header).
  let mainUi = null;

  pi.on("session_start", (_event, ctx) => {
    if (ctx?.hasUI && ctx.agent?.kind !== "sub") mainUi = ctx.ui;
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (ctx?.hasUI && ctx.agent?.kind !== "sub") mainUi = ctx.ui;
      const ui = ctx?.hasUI ? ctx.ui : mainUi;
      if (!ui) return { block: true, reason: "no way to ask the run's supervisor: the call is refused" };
      const input = slim(event.input ?? {});
      if (input === null) return { block: true, reason: "the call's input is too large for the run's guards to read: refused" };
      const proposed = proposeInputOf(event);
      /** @type {GatePayload} */
      const payload = {
        v: 1,
        toolCallId: String(event.toolCallId ?? ""),
        ...(event.parentToolCallId ? { parentToolCallId: String(event.parentToolCallId) } : {}),
        tool: String(event.toolName ?? ""),
        input,
        ...(proposed ? { plan: readPlan(ctx, proposed) } : {}),
        cwd: String(ctx?.cwd ?? ""),
        agent: ctx?.agent ? { kind: ctx.agent.kind, id: ctx.agent.id, name: ctx.agent.name } : null,
      };
      const answer = await ui.input(`${PERMISSION_TITLE_PREFIX}${JSON.stringify(payload)}`);
      if (typeof answer !== "string") return { block: true, reason: "no answer from the run's supervisor: refused" };
      if (answer === "allow") return undefined;
      const reason = answer.startsWith("deny:") ? answer.slice(5).trim() : "";
      return { block: true, reason: reason || "refused by the run's guards" };
    } catch (error) {
      return { block: true, reason: `the permission check failed (${String(error?.message ?? error).slice(0, 200)}): refused` };
    }
  });
}
