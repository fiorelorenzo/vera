// LOR-516: a write tool call that is retried must not run twice, and one whose outcome nobody
// saw must not be silently re-run. A turn that resumes after a restart, or a client that
// re-sends a call it never got an answer to, repeats the same call; for `dispatch_create_issue`
// that is two issues, for `dispatch_send_to_run` two messages to a worker, for `dispatch_issue`
// two workers on one branch.
//
// Each write is recorded under a key with a state:
//   pending          started, no result yet (in flight in this process)
//   done             finished; the result is kept and a retry gets it back, not a second run
//   failed           the tool threw; nothing is assumed to have happened, a retry runs again
//   outcome_unknown  was pending when its process died: it may or may not have happened. A retry
//                    is refused with that said plainly, so the person decides; never auto re-run.
//
// The key is the tool-call id when the caller supplies one (`_meta["librechat/toolCallId"]`,
// which the LibreChat clone does not send yet: see docs/servers/dispatch.md, LOR-516) and is
// otherwise derived from the tool, its canonical arguments and the conversation, honoured for a
// short window so two deliberately identical writes minutes apart are not merged.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WRITE_TOOLS = new Set(["dispatch_issue", "dispatch_repo_task", "dispatch_research", "dispatch_answer_run", "dispatch_send_to_run", "dispatch_create_issue"]);

const DERIVED_WINDOW_MS = 5 * 60 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// Two writes whose content is routinely identical on purpose ("yes" to a second question in the
// same run, "continue" twice): without a real tool-call id there is nothing that tells a retry
// from a deliberate repeat, and dropping the second leaves a worker blocked while the model
// reports success. They are receipted only when the caller supplies the id.
const NEEDS_CALL_ID = new Set(["dispatch_answer_run", "dispatch_send_to_run"]);

/** `null` when this call cannot be receipted safely (no id, and a tool whose repeats are legitimate). */
export function receiptKey({ tool, args, conversationId, toolCallId, userId }) {
  const id = String(toolCallId ?? "");
  const digest = createHash("sha256").update(`${tool}\n${canonical(args ?? {})}${userId ? `\nuser:${userId}` : ""}`).digest("hex");
  // The id alone is not trusted to be unique across conversations or edits (a provider can hand
  // out `call_1` twice, an approval card can edit the arguments): the content is part of the key.
  if (CALL_ID.test(id)) return { key: `id:${id}:${digest}`, windowMs: null };
  if (NEEDS_CALL_ID.has(tool)) return null;
  return { key: `h:${digest}:${conversationId ?? ""}`, windowMs: DERIVED_WINDOW_MS };
}

export function createReceipts({ dir = join(homedir(), ".local/state/agent-receipts"), now = Date.now } = {}) {
  const inflight = new Set();
  const fileOf = (key) => join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);

  function read(key) {
    try {
      return JSON.parse(readFileSync(fileOf(key), "utf8"));
    } catch {
      return null;
    }
  }
  function write(key, record) {
    mkdirSync(dir, { recursive: true });
    const file = fileOf(key);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, file);
  }

  return {
    /** Boot pass: whatever was pending belonged to a process that is gone, so its outcome is
     * unknown. Returns the receipts now in that state, for logging. Also drops old receipts. */
    recover() {
      const unknown = [];
      let names = [];
      try {
        names = readdirSync(dir).filter((n) => n.endsWith(".json"));
      } catch {
        return unknown;
      }
      for (const name of names) {
        const file = join(dir, name);
        let r;
        try {
          r = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          continue;
        }
        if (now() - Date.parse(r.at) > KEEP_MS) {
          rmSync(file, { force: true });
          continue;
        }
        if (r.state === "pending") {
          const next = { ...r, state: "outcome_unknown" };
          write(r.key, next);
          unknown.push(next);
        }
      }
      return unknown;
    },

    /**
     * Runs `fn` once per key. Returns `{ replay: true, receipt }` when the same write already
     * finished, `{ blocked: "in-flight" | "outcome-unknown", receipt }` when it must not run, and
     * `{ result }` otherwise. A thrown `fn` is recorded as failed and rethrown.
     */
    async once({ key, windowMs, tool }, fn) {
      const existing = read(key);
      const fresh = existing && (windowMs === null || now() - Date.parse(existing.at) <= windowMs);
      if (fresh) {
        if (existing.state === "done") return { replay: true, receipt: existing };
        if (existing.state === "outcome_unknown") return { blocked: "outcome-unknown", receipt: existing };
        if (existing.state === "pending") {
          // Pending in this process is a concurrent duplicate; pending from a process that is
          // gone is an unknown outcome (recover() normally converts it at boot).
          if (inflight.has(key)) return { blocked: "in-flight", receipt: existing };
          const next = { ...existing, state: "outcome_unknown" };
          write(key, next);
          return { blocked: "outcome-unknown", receipt: next };
        }
      }
      const start = { key, tool, state: "pending", at: new Date(now()).toISOString() };
      write(key, start);
      inflight.add(key);
      try {
        const result = await fn();
        write(key, { ...start, state: "done", result });
        return { result };
      } catch (e) {
        write(key, { ...start, state: "failed", error: String(e?.message ?? e) });
        throw e;
      } finally {
        inflight.delete(key);
      }
    },
  };
}

/**
 * Wraps a tool dispatcher `call(name, args, conversationId) -> { isError, text }`: write tools
 * run once per key; everything else passes straight through.
 */
export function withReceipts(call, receipts, { log = () => {} } = {}) {
  return async function receipted(name, args, conversationId, toolCallId, caller) {
    if (!WRITE_TOOLS.has(name)) return call(name, args, conversationId, caller);
    // The person is part of the key (LOR-637): two people's identical writes are two writes, and one never gets the other's receipt.
    const derived = receiptKey({ tool: name, args, conversationId, toolCallId, userId: caller?.userId });
    if (!derived) return call(name, args, conversationId, caller);
    const { key, windowMs } = derived;
    let outcome;
    try {
      outcome = await receipts.once({ key, windowMs, tool: name }, async () => {
        const out = await call(name, args, conversationId, caller);
        // A tool that answered with an error did not do its write; record it as a failure so a
        // retry runs, without turning the answer into an exception.
        if (out.isError) throw Object.assign(new Error(out.text), { toolResult: out });
        return out;
      });
    } catch (e) {
      if (e.toolResult) return e.toolResult;
      throw e;
    }
    if (outcome.replay) {
      log(`write ${name}: replayed the receipt from ${outcome.receipt.at}`);
      return { isError: false, text: JSON.stringify({ alreadyDone: true, at: outcome.receipt.at, result: outcome.receipt.result.text, note: "This exact write already ran and was not repeated. If you meant a second, distinct one, say so and change what it carries." }) };
    }
    if (outcome.blocked === "in-flight") {
      return { isError: true, text: `${name} with these exact arguments is already running; wait for it instead of repeating it.` };
    }
    if (outcome.blocked === "outcome-unknown") {
      return {
        isError: true,
        text: `A previous ${name} with these exact arguments started at ${outcome.receipt.at} and never reported back, so it may or may not have happened. Do not run it again. Check (list_runs, run_status, the tracker), then tell the person what you found and let them decide.`,
      };
    }
    return outcome.result;
  };
}
