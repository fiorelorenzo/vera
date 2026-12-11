// How the head reaches a run's supervisor while the run works (LOR-1116, LOR-1117): to write to the agent or to one of its sub-agents and to stop a sub-agent. The supervisor is a detached
// process of its own (`worker-supervisor.mjs`) that owns omp's stdio, so a request cannot be a call into it; it is a line appended to the run's control file, which the supervisor reads as it
// grows, and its answer is a typed event (`control.result`) in the run's event log, which the caller reads back. Files, as the gate store is: nothing to listen on, nothing lost by a restart of
// the dispatch service, and the only writer is the head's own action on the person's own run (`dispatch.mjs`, never `/mcp`).
//
//   control file   `<run>.control.jsonl` beside the events file; one JSON object a line: `{ reqId, at, type, ... }`
//                    type `note`            { noteId, text }            the person's note to the agent: omp's `steer` (it interrupts at the next step) or, when it is idle, `follow_up`
//                    type `subagent.steer`  { subagentId, text }        a message to one running sub-agent, as its user
//                    type `subagent.cancel` { subagentId }              stops one running sub-agent and leaves the others and the agent going
//   answer         `control.result` { reqId, action, ok, via?, error? } in the events file, written once the request was carried out or refused

import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readRunEvents } from "@assistant/harness/run-events.mjs";

/** The control file of a run, beside its events file. */
export const controlPathOf = (eventsFile) => (String(eventsFile).endsWith(".events.jsonl") ? `${String(eventsFile).slice(0, -".events.jsonl".length)}.control.jsonl` : `${eventsFile}.control`);

export const CONTROL_TYPES = Object.freeze(["note", "subagent.steer", "subagent.cancel"]);
const SUBAGENT_ID = /^[A-Za-z0-9._:-]{1,80}$/;
export const NOTE_MAX = 4000;
export const isSubagentId = (id) => typeof id === "string" && SUBAGENT_ID.test(id);

/** Appends one request to the run's control file and returns its id. The caller has checked who is asking and that the run is theirs. */
export function sendControl(controlFile, command) {
  if (!CONTROL_TYPES.includes(command?.type)) throw new Error(`a control request is one of ${CONTROL_TYPES.join(", ")}`);
  const reqId = `req-${randomUUID().slice(0, 12)}`;
  appendFileSync(controlFile, `${JSON.stringify({ reqId, at: new Date().toISOString(), ...command })}\n`, { mode: 0o600 });
  return reqId;
}

/**
 * Waits for the supervisor's answer to a request: the `control.result` event with its id. `null` when none came in `timeoutMs` (a supervisor that is gone or busy), which is how a caller
 * knows to fall back. Reads the events file, which the supervisor appends to as it writes.
 * @returns {Promise<{ reqId: string, action: string, ok: boolean, via?: string, error?: string } | null>}
 */
export async function awaitControlResult(eventsFile, reqId, { timeoutMs = 4000, pollMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = readRunEvents(eventsFile).findLast((e) => e.type === "control.result" && e.reqId === reqId);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * The supervisor's side: reads each request appended to the control file, in order, one at a time, and hands it to `onRequest`. Starts at the beginning of the file (a request written before the
 * supervisor looked is still carried out), keeps a request it has seen from running twice, and ignores a line that does not parse (a torn write is whole by the next look).
 *
 * @param {string} file
 * @param {(request: any) => Promise<void> | void} onRequest
 * @returns {{ close: () => void }}
 */
export function watchControl(file, onRequest, { pollMs = 150 } = {}) {
  let offset = 0;
  let tail = "";
  let busy = false;
  let closed = false;
  const seen = new Set();
  const lines = () => {
    if (!existsSync(file)) return [];
    const size = statSync(file).size;
    if (size <= offset) return [];
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(size - offset);
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      offset += read;
      tail += buffer.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const parts = tail.split("\n");
    tail = parts.pop() ?? "";
    return parts.filter((line) => line.trim());
  };
  const tick = async () => {
    if (busy || closed) return;
    busy = true;
    try {
      for (const line of lines()) {
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          continue;
        }
        if (!request || typeof request.reqId !== "string" || seen.has(request.reqId)) continue;
        seen.add(request.reqId);
        try {
          await onRequest(request);
        } catch {
          // a request that failed to be carried out is answered by its handler; nothing here ends the watch
        }
      }
    } catch {
      // an unreadable file is read again at the next look
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), pollMs);
  timer.unref();
  void tick();
  return { close: () => { closed = true; clearInterval(timer); } };
}
