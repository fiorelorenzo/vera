// The second look at open questions that were made before a question needed a proof (`proveContradiction`, `conflicts.mjs`). A record without `proof` is judged again, one single-pair
// call each, the same check a new pair passes: two verbatim quotes, one from each side, that state different values of one attribute. One that passes keeps its proof and stays a
// question. One that fails is closed as `dismissed`: never as the person's answer, never invalidating a memory, listed with what the cleanup did this week with an Undo that reopens it
// (`undoSettled`). A rule's proposal that the record had opened is refused first, since a refused proposal is the one thing that would otherwise be read as "the person kept the rule".
//
// Bounded: at most `callsPerRun` calls a run, the oldest records first, so the backlog of an archive is worked off over several runs and a run costs the same however many are open. A
// record the person answered or put off (`deferredAt`) is never touched, and neither is one the person reopened from the list of dismissals (`reopenedAt`): they asked for it. A record
// that was undone because a settlement was wrong (`undoneAt`) is checked like any other: it reopened for that reason, which does not make it a contradiction.
import { line, proveContradiction } from "./conflicts.mjs";
import { kindOf } from "./library-answers.mjs";
import { libraryProofLines } from "./library-conflicts.mjs";

export const RECHECK_LIMITS = Object.freeze({
  callsPerRun: 120,
  modelTimeoutMs: 120_000,
});

/** The reason a dismissed record carries, and the one a refused rule proposal is given. */
export const DISMISSED_REASON = "not a contradiction on re-check";

/** Whether the re-check looks at a record: open, no proof yet, not put off by the person and not reopened by them. */
export const needsRecheck = (record) => record.state === "open" && !record.proof && !record.deferredAt && !record.reopenedAt;

const dayOf = (iso) => (iso ? String(iso).slice(0, 10) : "");

/** What `proveContradiction` takes for a stored record: a pair of memories, or a memory and the passage of its rule or skill. */
export function proofInputOf(record) {
  const kind = kindOf(record);
  if (kind === "memory") {
    const fact = (side) => ({ id: side.id, fact_type: side.type, date: side.date, tags: side.tags ?? [], text: side.text });
    return { lineA: line("A", fact(record.a)), lineB: line("B", fact(record.b)), textA: record.a.text, textB: record.b.text };
  }
  const label = kind === "rule" ? `rule ${record.rule.target}` : `${record.skill.scope === "team" ? "team skill" : "skill"} ${record.skill.name}`;
  return libraryProofLines({ id: record.a.id, day: dayOf(record.a.date), text: record.a.text }, { label, day: dayOf(record.b.date), text: record.b.text });
}

/**
 * The re-check of one archive's open records.
 *
 * @param {object} args
 * @param {ReturnType<import("./conflicts.mjs").createConflictStore>} args.store
 * @param {string} args.bank
 * @param {(request: object) => Promise<object>} args.callModel
 * @param {ReturnType<import("./library-client.mjs").createLibraryClient>|null} [args.library] - needed to refuse the proposal of a rule record before it is closed; without it such a record is left as it is.
 * @param {boolean} [args.dryRun] - the same calls, nothing written and no proposal refused; `results` says what a real run would do.
 * @returns {Promise<{ counts: object, failures: string[], results: Array<{ record: object, proof: object|null, outcome: "stays"|"dismiss"|"failed"|"blocked" }>, skipped: { proven: number, putOff: number, reopened: number } }>}
 */
export async function recheckOpenRecords({ store, bank, callModel, library = null, dryRun = false, now = Date.now, limits = RECHECK_LIMITS, log = () => {} }) {
  const counts = { conflictsRechecked: 0, conflictsDismissed: 0, conflictsProven: 0, conflictsRecheckPending: 0 };
  const failures = [];
  const results = [];
  const open = Object.values(store.read(bank).records).filter((r) => r.state === "open");
  const skipped = { proven: open.filter((r) => r.proof).length, putOff: open.filter((r) => !r.proof && r.deferredAt).length, reopened: open.filter((r) => !r.proof && !r.deferredAt && r.reopenedAt).length };
  const due = open.filter(needsRecheck).sort((p, q) => String(p.createdAt ?? "").localeCompare(String(q.createdAt ?? "")) || p.id.localeCompare(q.id));
  const picked = due.slice(0, limits.callsPerRun);
  counts.conflictsRecheckPending = due.length - picked.length;
  const stamp = () => new Date(now()).toISOString();

  for (const record of picked) {
    let proof;
    try {
      proof = await proveContradiction({ callModel, ...proofInputOf(record), timeoutMs: limits.modelTimeoutMs });
    } catch (err) {
      failures.push(`recheck ${record.id}: ${err.message}`);
      results.push({ record, proof: null, outcome: "failed" });
      continue;
    }
    counts.conflictsRechecked += 1;
    if (proof.ok) {
      counts.conflictsProven += 1;
      results.push({ record, proof, outcome: "stays" });
      if (!dryRun) {
        store.update(bank, (data) => {
          const r = data.records[record.id];
          if (r?.state === "open" && !r.proof) r.proof = { ...proof, at: stamp() };
        }, new Date(now()));
      }
      continue;
    }
    if (dryRun) {
      results.push({ record, proof, outcome: "dismiss" });
      continue;
    }
    // A rule's proposal is refused before the record closes: a refused proposal on a record that is no longer open is read by nobody.
    if (kindOf(record) === "rule" && record.rule.proposal) {
      try {
        if (!library) throw Object.assign(new Error("this installation has no skills service"), { status: 0 });
        await library.decide(bank, record.rule.proposal, "refuse", `${DISMISSED_REASON}: no contradiction between the memory and the rule`);
      } catch (err) {
        // Decided elsewhere (400, 404): the next look at the questions closes the record from the proposal. Otherwise the service did not answer: left as it is, tried again next run.
        if (err.status !== 400 && err.status !== 404) failures.push(`recheck ${record.id}: the proposal could not be refused: ${err.message}`);
        results.push({ record, proof, outcome: "blocked" });
        continue;
      }
    }
    let closed = false;
    store.update(bank, (data) => {
      const r = data.records[record.id];
      // Answered or put off while the model was thinking: the person's word stands.
      if (r?.state !== "open" || r.deferredAt) return;
      r.state = "dismissed";
      r.dismissed = { reason: DISMISSED_REASON, at: stamp(), proof };
      r.updatedAt = stamp();
      closed = true;
    }, new Date(now()));
    if (closed) {
      counts.conflictsDismissed += 1;
      log({ level: "info", msg: "memory cleanup closed a question that is not a contradiction", conflict: record.id });
    }
    results.push({ record, proof, outcome: "dismiss" });
  }
  return { counts, failures, results, skipped };
}
