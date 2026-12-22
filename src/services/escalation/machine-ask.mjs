// A connected machine's coding agent asks its person a question and reads the answer.
//
// The head's machine relay (`apps/librechat/.../machinesRemote.js`) calls `/head/ask/machine` as the machine's person, after the machine's
// key was checked. The question is a gate of that person like any other: a push to their phone, a card in the head, the first answer wins.
// It approves nothing by itself: the answer is text the agent reads, and only the machine that asked can read it.
//
// The record is the gate store's, so another surface (a tracker comment, a chat message) can carry the same question by its gate id, write
// what it sent with `recordDelivery` and answer with `resolve`.
import { ownsRecord } from "../../tenant/scope.mjs";
import { machineRequester } from "./machine-handoff.mjs";

export const DEFAULT_EXPIRES_MIN = 24 * 60;
export const MIN_EXPIRES_MIN = 1;
/** The store answers a gate nobody answered after two days, so a longer window would be a promise it does not keep. */
export const MAX_EXPIRES_MIN = 2 * 24 * 60;
export const MAX_QUESTION = 2000;
export const MAX_CONTEXT = 4000;
export const MAX_OPTIONS = 12;
export const MAX_OPTION = 200;
/** Questions one machine may have waiting at once, and may send in an hour, so a loop cannot fill a person's phone. */
export const MAX_PENDING = 10;
export const MAX_PER_HOUR = 30;
export const EXPIRED = "expired: nobody answered in time";
export const WITHDRAWN = "expired: the machine that asked may no longer ask";

const GATE_ID = /^gate-[0-9a-f-]{36}$/;
const MACHINE_NAME = 60;

const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
const ok = (extra) => ({ status: 200, body: { ok: true, ...extra } });
const line = (value, max) => typeof value === "string" && value.trim() !== "" && value.trim().length <= max;

/** The arguments of a question, checked: `{ args }` or `{ reason }`. */
export function askArguments(payload) {
  const { question, options = [], context, expiresMin = DEFAULT_EXPIRES_MIN } = payload ?? {};
  if (!line(question, MAX_QUESTION)) return { reason: `question is some text of up to ${MAX_QUESTION} characters` };
  if (!Array.isArray(options) || options.length > MAX_OPTIONS || !options.every((option) => line(option, MAX_OPTION))) return { reason: `options are up to ${MAX_OPTIONS} lines of up to ${MAX_OPTION} characters` };
  if (context !== undefined && !line(context, MAX_CONTEXT)) return { reason: `context is some text of up to ${MAX_CONTEXT} characters` };
  if (!Number.isFinite(expiresMin) || expiresMin < MIN_EXPIRES_MIN || expiresMin > MAX_EXPIRES_MIN) return { reason: `expiresMin is a number of minutes from ${MIN_EXPIRES_MIN} to ${MAX_EXPIRES_MIN}` };
  return { args: { question: question.trim(), options: options.map((option) => option.trim()), context: context?.trim(), expiresMin } };
}

const HOUR_MS = 60 * 60 * 1000;

/** Whether `gate` is a machine's question whose window has passed. */
const overdue = (gate, at) => gate.status === "pending" && Date.parse(gate.form?.ask?.expiresAt ?? "") <= at;

/**
 * @param {object} deps
 * @param {Pick<ReturnType<import("./gate-store.mjs").createGateBroker>, "create" | "list" | "resolve">} deps.gates
 * @param {() => object|null} deps.tenant
 * @param {() => number} [deps.now]
 */
export function createMachineAsks({ gates, tenant, now = Date.now }) {
  /** The creation under way for each machine: its limits are counted and its question written one at a time. */
  const queues = new Map();
  function inTurn(machine, run) {
    const next = (queues.get(machine) ?? Promise.resolve()).then(run, run);
    queues.set(machine, next.catch(() => {}));
    return next;
  }

  /** Closes a question nobody may answer any more. `closed` is what tells it from an answer, whatever its words. */
  async function expire(gate, resolution = EXPIRED) {
    try {
      await gates.resolve({ gateId: gate.id, resolution, closed: "expired" });
    } catch (e) {
      if (e.code !== "ALREADY_RESOLVED") throw e;
    }
  }

  /** Closes every question of `pending` whose window has passed; the ids closed. Run by the service on each pass over its gates. */
  async function expireDue(pending) {
    const due = pending.filter((gate) => overdue(gate, now()));
    for (const gate of due) await expire(gate);
    return new Set(due.map((gate) => gate.id));
  }

  /** `{ machine, name?, question, options?, context?, expiresMin? }` from the relay, for `caller`. */
  async function create(payload, caller) {
    const requester = machineRequester(payload?.machine);
    if (!requester) return refuse(400, "invalid", "x-vera-machine is not a machine id");
    if (!caller.userId) return refuse(403, "forbidden", "this account has no user to ask");
    const checked = askArguments(payload);
    if (!checked.args) return refuse(400, "invalid", checked.reason);
    return inTurn(`${caller.userId}/${payload.machine}`, () => write(payload, caller, checked.args));
  }

  async function write(payload, caller, { question, options, context, expiresMin }) {
    const { gates: all } = await gates.list({ userId: caller.userId });
    const mine = all.filter((gate) => gate.form?.ask?.machine === payload.machine);
    if (mine.filter((gate) => gate.status === "pending" && !overdue(gate, now())).length >= MAX_PENDING) {
      return refuse(429, "too-many", `this machine already has ${MAX_PENDING} questions waiting`);
    }
    if (mine.filter((gate) => Date.parse(gate.createdAt) > now() - HOUR_MS).length >= MAX_PER_HOUR) {
      return refuse(429, "too-many", `this machine has asked ${MAX_PER_HOUR} questions in the last hour`);
    }
    const name = line(payload.name, MACHINE_NAME) ? payload.name.trim() : payload.machine;
    const expiresAt = new Date(now() + Math.round(expiresMin * 60_000)).toISOString();
    const { gateId } = await gates.create({
      userId: caller.userId,
      // The first paragraph is what the push shows. The machine's name is the head's to say (`form.ask.name`), never part of the text.
      question: [question, context].filter(Boolean).join("\n\n"),
      options,
      form: { ask: { machine: payload.machine, name, expiresAt } },
    });
    return ok({ id: gateId, deadline: expiresAt });
  }

  /** `{ machine }`: closes the machine's waiting questions, for a machine disconnected or whose questions were switched off. */
  async function close(payload, caller) {
    const { machine } = payload ?? {};
    if (!machineRequester(machine) || !caller.userId) return refuse(400, "invalid", "x-vera-machine is not a machine id");
    const { gates: pending } = await gates.list({ status: "pending", userId: caller.userId });
    const open = pending.filter((gate) => gate.form?.ask?.machine === machine);
    for (const gate of open) await expire(gate, WITHDRAWN);
    return ok({ closed: open.length });
  }

  /** `{ machine, id }`: where the question stands. Another machine's or person's question is one that does not exist. */
  async function read(payload, caller) {
    const { machine, id } = payload ?? {};
    if (!machineRequester(machine) || typeof id !== "string" || !GATE_ID.test(id)) return refuse(404, "no-ask", "there is no such question for this machine");
    let [gate] = (await gates.list({ gateId: id })).gates;
    if (!gate || gate.form?.ask?.machine !== machine || !ownsRecord(tenant(), caller, gate.userId)) return refuse(404, "no-ask", "there is no such question for this machine");
    if (overdue(gate, now())) {
      await expire(gate);
      [gate] = (await gates.list({ gateId: id })).gates;
    }
    const status = gate.status === "pending" ? "pending" : gate.closed ? "expired" : "answered";
    return ok({ status, answer: status === "answered" ? gate.resolution : null, deadline: gate.form.ask.expiresAt, now: new Date(now()).toISOString() });
  }

  return { create, read, close, expireDue };
}
