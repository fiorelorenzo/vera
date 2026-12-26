// The gate store: a named-option question
// a worker, the screen handoff or a password request is blocked on, kept in a store the escalation
// service owns, with no orchestrator behind it. It replaces the Orca orchestration gates this product
// used to create and poll (run, task, worktree and an attribution terminal per call): a gate here
// is keyed by the dispatch run it blocks (`runId`, a dispatch run's own identifier) or by its
// `kind` for the service's own (`handoff`, `password`, `runId` null).
//
// Why files and not an HTTP call to the escalation service. The writers are separate processes:
// the escalation service itself (a handoff, a password request, a decision page's answer), the
// dispatch worker's `worker-ask.mjs --gate`, the supervisor (a tool call put to omp's permission gate) and the head's
// answer route. A file store needs none of them to be up when another writes, survives every
// restart with nothing to replay, and needs no key to plumb: the same uid that owns the dispatch
// records owns this directory (0700). Two writers are safe without a lock because no file is ever
// rewritten:
//   - a gate is `<id>.json`, written once, whole, under a name nobody else can have (a fresh UUID);
//   - its answer is `<id>.resolved.json`, created exclusively (`link(2)` of a fully written temp
//     file fails with EEXIST when it exists), so of two answers exactly one lands and the other
//     learns it lost. A reader never sees half a file: both are made by writing a temp file and
//     linking it into place.
// A gate is pending until its answer file exists. Resolved gates are removed by `prune()` after a
// week, and a gate nobody answered after two days is answered `expired` by it, so the directory
// does not grow and a dead question does not stay answerable forever (but for the ones their maker withdraws itself, see `prune`). A file that cannot be parsed
// (it cannot be a torn write, only a damaged disk or a hand edit) is skipped and named in `list`'s
// `unreadable`, so one bad file does not hide every other gate and is not silently dropped either.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAbout } from "../../shared/question.mjs";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";

export const KINDS = Object.freeze(["gate", "handoff", "password", "plan", "ask"]);
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const GATE_ID = /^gate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_QUESTION = 20_000;
const MAX_OPTIONS = 12;
const MAX_OPTION = 200;
export const MAX_RESOLUTION = 16_000;
/** A `plan` or an `ask` gate carries what the person is shown as structured data (`form`): the plan, or the agent's form. */
const MAX_FORM = 80_000;

export const RESOLVED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_TTL_MS = 2 * 24 * 60 * 60 * 1000;
export const EXPIRED_RESOLUTION = "expired: nobody answered";

/** Where the gates live: the escalation service's own state directory, overridable for a test or a smoke run. */
export function defaultGatesDir() {
  return process.env.ESCALATION_GATES_DIR || join(homedir(), ".local/state/agent-escalation/gates");
}

/** Thrown by `resolve` when the gate was answered first by somebody else. */
export class AlreadyResolved extends Error {
  constructor(gateId) {
    super(`gate ${gateId} is already resolved`);
    this.name = "AlreadyResolved";
    this.code = "ALREADY_RESOLVED";
  }
}

function checkId(gateId) {
  if (typeof gateId !== "string" || !GATE_ID.test(gateId)) throw new Error("malformed gate id");
}

/** Writes `data` whole under `path`, failing with `false` when `path` exists. Never leaves a partial file. */
function writeExclusive(path, data) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // The link either landed or it did not; a leftover temp name is swept by `prune`.
    }
  }
}

function syncDir(dir) {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // A filesystem that cannot fsync a directory still holds the file; this only narrows a power-loss window.
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/** Like `readJson`, but a file that cannot be parsed is `undefined` (damaged) rather than a throw. */
function readJsonOrDamaged(path) {
  try {
    return readJson(path);
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

/**
 * @typedef {Object} CreateGateArgs
 * @property {string|null} [runId] - the dispatch run's own identifier this gate blocks, null for the
 *   service's own gates (a screen handoff, a password request) that no run owns.
 * @property {string} question - the text shown to whoever resolves the gate.
 * @property {string[]} [options] - the named choices a resolution is usually one of (a typed reply is allowed too).
 * @property {"gate"|"handoff"|"password"|"plan"|"ask"} [kind] - what kind of answer it asks for; `gate` by default. A `plan` is the agent's plan waiting for approval and an `ask` is the agent's own form
 *   waiting for the person's answers: both were answered in a run's task panel only, with a structured resolution (a JSON text), never by a tapped option. Nothing makes them any more; the store still reads them.
 * @property {object|null} [form] - for a `plan` or an `ask` (or, on a `gate`, `{ ask }`, the machine that asked and until when, `{ lease }`, the key a lease's question is about, or `{ code }`, a question of Vera Code, with `about`, what it is about, or `{ plan }`, a question of a plan, with its `about`): what the panel draws (`{ title, plan }` or `{ html }`), kept in the gate's file so it survives a restart of any service.
 * @property {string|null} [userId] - the user the gate is for: the stamp of the run it blocks, or of the
 *   person who asked for a handoff or a password. Null or absent is an unstamped gate (the owner's).
 * @property {boolean} [silent] - the person is looking at the question already (a screen they took from the panel themselves): the
 *   service announces it with no push to any device. Absent is a gate that is pushed.
 *
 * @typedef {Object} CreateGateResult
 * @property {string} gateId
 * @property {string|null} runId - the run this gate blocks, as given.
 */

/**
 * @typedef {Object} ListGatesArgs
 * @property {string} [runId] - restrict to one run's gates.
 * @property {string} [gateId] - restrict to one gate.
 * @property {string} [status] - `pending` or `resolved`.
 * @property {string} [kind]
 * @property {string|null} [userId] - keep only the gates stamped with this user id (null: the unstamped ones);
 *   absent keeps every gate, which is what the service's own housekeeping wants.
 *
 * @typedef {Object} Gate
 * @property {string} id
 * @property {string|null} runId
 * @property {string} [userId] - the stamp it was created with; absent when it has none (an unstamped gate is the owner's)
 * @property {"gate"|"handoff"|"password"|"plan"|"ask"} kind
 * @property {object} [form] - as given at creation; absent for a gate that has none
 * @property {string} question
 * @property {string[]} options
 * @property {"pending"|"resolved"} status
 * @property {string|null} resolution
 * @property {string} [closed] - `expired` when nobody answered and the service closed it, `withdrawn` when whoever asked took it back;
 *   absent for a person's answer.
 * @property {string|null} resolvedAt
 * @property {string} createdAt
 *
 * @typedef {Object} ListGatesResult
 * @property {Gate[]} gates
 */

/**
 * @typedef {Object} ResolveGateArgs
 * @property {string} gateId
 * @property {string} resolution - the literal reply text, or the tapped option's label. The first
 *   resolution wins; resolving a gate that is already answered throws.
 */

/**
 * @typedef {Object} GateBroker
 * @property {(args: CreateGateArgs) => Promise<CreateGateResult>} create
 * @property {(args: ListGatesArgs) => Promise<ListGatesResult>} list
 * @property {(args: ResolveGateArgs) => Promise<void>} resolve
 */

/**
 * @param {{ dir?: () => string, now?: () => number }} [opts] `dir` is read on every call, so a
 *   process whose environment changed (a test) is followed.
 * @returns {GateBroker & { prune: Function, dir: () => string }}
 */
export function createGateBroker({ dir = defaultGatesDir, now = Date.now } = {}) {
  const ensure = () => {
    const d = dir();
    mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  };

  const shape = (record, answer) => ({
    id: record.id,
    runId: record.runId ?? null,
    ...(record.userId ? { userId: record.userId } : {}),
    ...(record.silent ? { silent: true } : {}),
    kind: record.kind,
    question: record.question,
    options: record.options,
    ...(record.form ? { form: record.form } : {}),
    createdAt: record.createdAt,
    ...(answer?.answer ? { answer: answer.answer } : {}),
    status: answer ? "resolved" : "pending",
    resolution: answer?.resolution ?? null,
    ...(answer?.closed ? { closed: answer.closed } : {}),
    resolvedAt: answer?.resolvedAt ?? null,
  });

  /** @type {GateBroker["create"]} */
  async function create({ runId = null, question, options = [], kind = "gate", userId = null, silent = false, form = null } = {}) {
    if (userId !== null && userId !== undefined && (typeof userId !== "string" || !userId.trim())) throw new Error("a gate's userId is a user id or null");
    if (runId !== null && (typeof runId !== "string" || !RUN_ID.test(runId))) throw new Error("a gate's runId is a dispatch run identifier or null");
    if (!KINDS.includes(kind)) throw new Error(`a gate's kind is one of ${KINDS.join(", ")}`);
    if (typeof question !== "string" || !question.trim()) throw new Error("a gate needs a question");
    if (question.length > MAX_QUESTION) throw new Error("the gate's question is too long");
    if (!Array.isArray(options) || options.length > MAX_OPTIONS || options.some((o) => typeof o !== "string" || !o.trim() || o.length > MAX_OPTION)) {
      throw new Error(`a gate's options are at most ${MAX_OPTIONS} non-empty strings of ${MAX_OPTION} characters`);
    }
    if (form !== null && form !== undefined) {
      // A plan and an ask carry what the panel draws; a lease's question carries which key is asked for, and for what, so the head's card can say it.
      const keys = form !== null && typeof form === "object" && !Array.isArray(form) ? Object.keys(form).sort().join() : "";
      if (kind !== "plan" && kind !== "ask" && !(kind === "gate" && ["lease", "ask", "code", "requestedSchema,source", "about,code", "about,code,requestedSchema", "about,requestedSchema,source", "about,plan", "about,plan,requestedSchema"].includes(keys))) {
        throw new Error("only a plan or an ask gate carries a form (and a lease's question its key, a machine's question its machine, a question its schema, a question of Vera Code its mark and what it is about, and a plan's question its plan)");
      }
      if (typeof form !== "object" || Array.isArray(form) || JSON.stringify(form).length > MAX_FORM) throw new Error("a gate's form is an object of at most 80000 characters");
      if (form.about !== undefined && !isAbout(form.about)) throw new Error("a gate's `about` is not one this version reads");
    }
    const d = ensure();
    const id = `gate-${randomUUID()}`;
    // The stamp is written only when there is one: a one-user installation keeps writing the file it always wrote.
    const record = { id, runId, kind, question, options: [...options], createdAt: new Date(now()).toISOString(), ...(userId ? { userId } : {}), ...(silent === true ? { silent: true } : {}), ...(form ? { form } : {}) };
    if (!writeExclusive(join(d, `${id}.json`), JSON.stringify(record))) throw new Error("gate id collision");
    syncDir(d);
    return { gateId: id, runId };
  }

  /** @type {GateBroker["list"]} */
  async function list({ runId, gateId, status, kind, userId } = {}) {
    if (gateId !== undefined) checkId(gateId);
    const d = dir();
    let names;
    try {
      names = readdirSync(d);
    } catch (e) {
      if (e.code === "ENOENT") return { gates: [], unreadable: [] };
      throw e;
    }
    const resolved = new Set(names.filter((n) => n.endsWith(".resolved.json")).map((n) => n.slice(0, -".resolved.json".length)));
    const gates = [];
    const unreadable = [];
    for (const name of names) {
      if (!name.startsWith("gate-") || !name.endsWith(".json") || name.endsWith(".resolved.json")) continue;
      const id = name.slice(0, -".json".length);
      if (gateId !== undefined && id !== gateId) continue;
      if (status === "pending" && resolved.has(id)) continue;
      const record = readJsonOrDamaged(join(d, name));
      if (record === undefined || (record && record.id !== id)) {
        unreadable.push(name);
        continue;
      }
      if (!record) continue;
      if (runId !== undefined && (record.runId ?? null) !== runId) continue;
      if (kind !== undefined && record.kind !== kind) continue;
      // `userId` given (a user id, or null for the unstamped ones) keeps only the gates stamped exactly so; absent is every gate.
      if (userId !== undefined && (record.userId ?? null) !== userId) continue;
      const answer = resolved.has(id) ? readJsonOrDamaged(join(d, `${id}.resolved.json`)) : null;
      if (answer === undefined) {
        unreadable.push(`${id}.resolved.json`);
        continue;
      }
      const gate = shape(record, answer);
      if (status !== undefined && gate.status !== status) continue;
      gates.push(gate);
    }
    gates.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { gates, unreadable };
  }

  /**
   * The delivery ledger: that `surface` carried this gate, and what it says of it (a notification's tag, a comment's id). One file per gate
   * and surface, written once, so a second pass of the same surface changes nothing. Answers whether this call wrote it.
   */
  async function recordDelivery({ gateId, surface, ref = null }) {
    checkId(gateId);
    if (typeof surface !== "string" || !/^[a-z]{1,32}$/.test(surface)) throw new Error("a surface is a short lowercase name");
    const d = dir();
    if (!readJson(join(d, `${gateId}.json`))) throw new Error(`gate ${gateId} not found`);
    return writeExclusive(join(d, `${gateId}.delivered.${surface}`), JSON.stringify({ ref, at: new Date(now()).toISOString() }));
  }

  /** What the ledger holds of a gate: `{ <surface>: { ref, at } }`. */
  async function deliveries({ gateId }) {
    checkId(gateId);
    const d = dir();
    const prefix = `${gateId}.delivered.`;
    let names;
    try {
      names = readdirSync(d);
    } catch (e) {
      if (e.code === "ENOENT") return {};
      throw e;
    }
    return Object.fromEntries(names.filter((n) => n.startsWith(prefix) && /^[a-z]+$/.test(n.slice(prefix.length))).map((n) => [n.slice(prefix.length), readJsonOrDamaged(join(d, n))]));
  }

  /** @type {GateBroker["resolve"]} */
  async function resolve({ gateId, resolution, answer = null, closed = null } = {}) {
    checkId(gateId);
    if (typeof resolution !== "string" || !resolution.trim()) throw new Error("a resolution is the option chosen or the reply typed, not empty");
    if (resolution.length > MAX_RESOLUTION) throw new Error("the resolution is too long");
    const d = dir();
    if (!readJson(join(d, `${gateId}.json`))) throw new Error(`gate ${gateId} not found`);
    const landed = writeExclusive(join(d, `${gateId}.resolved.json`), JSON.stringify({ resolution, ...(answer ? { answer } : {}), resolvedAt: new Date(now()).toISOString(), ...(closed ? { closed } : {}) }));
    if (!landed) throw new AlreadyResolved(gateId);
    syncDir(d);
  }

  /**
   * Housekeeping, called by the escalation service: answers a gate nobody answered within
   * `pendingTtlMs` as expired, removes a gate answered more than `resolvedTtlMs` ago, and any
   * temp file a crashed writer left. Returns what it did, for the log.
   */
  async function prune({ resolvedTtlMs = RESOLVED_TTL_MS, pendingTtlMs = PENDING_TTL_MS } = {}) {
    const d = dir();
    let names;
    try {
      names = readdirSync(d);
    } catch (e) {
      if (e.code === "ENOENT") return { removed: 0, expired: 0 };
      throw e;
    }
    let removed = 0;
    let expired = 0;
    const t = now();
    const { gates } = await list({});
    for (const g of gates) {
      /**
       * An artifact's record lasts as long as its artifact, which cancels it (`artifacts/records.mjs`). A question of Vera Code or of a plan
       * stays until it is answered or its service withdraws it: nobody answering is never a no.
       */
      const lasts = g.form?.source === "artifact" || g.form?.source === "finding" || g.form?.code === true || g.form?.plan !== undefined;
      if (g.status === "pending" && !lasts && t - Date.parse(g.createdAt) > pendingTtlMs) {
        try {
          await resolve({ gateId: g.id, resolution: EXPIRED_RESOLUTION, closed: "expired" });
          expired += 1;
        } catch (e) {
          if (e.code !== "ALREADY_RESOLVED") throw e;
        }
      } else if (g.status === "resolved" && t - Date.parse(g.resolvedAt) > resolvedTtlMs) {
        const ledger = names.filter((name) => name.startsWith(`${g.id}.delivered.`));
        for (const f of [...ledger, `${g.id}.resolved.json`, `${g.id}.json`]) {
          try {
            unlinkSync(join(d, f));
          } catch (e) {
            if (e.code !== "ENOENT") throw e;
          }
        }
        removed += 1;
      }
    }
    for (const name of names) {
      if (!/\.tmp-\d+-[0-9a-f]{8}$/.test(name)) continue;
      try {
        // A writer holds its temp name for the length of one write and one link; a minute old is a crash.
        if (t - statSync(join(d, name)).mtimeMs > 60_000) unlinkSync(join(d, name));
      } catch {
        // Already gone: nothing to sweep.
      }
    }
    return { removed, expired };
  }

  /** Removes a gate, its answer and its delivery records (a person being erased); true when there was one. */
  async function remove(gateId) {
    const d = dir();
    if (typeof gateId !== "string" || !/^[A-Za-z0-9_-]+$/.test(gateId)) throw new Error("a gate id");
    let names = [];
    try {
      names = readdirSync(d);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    const theirs = names.filter((name) => name === `${gateId}.json` || name.startsWith(`${gateId}.`));
    // The record last: a removal stopped half way is found and finished by the next.
    for (const name of theirs.sort((a, b) => Number(a === `${gateId}.json`) - Number(b === `${gateId}.json`))) rmSync(join(d, name), { force: true });
    return theirs.length > 0;
  }

  return { create, list, resolve, prune, remove, dir, recordDelivery, deliveries };
}

/** @type {ReturnType<typeof createGateBroker>} */
export const gateBroker = createGateBroker();
