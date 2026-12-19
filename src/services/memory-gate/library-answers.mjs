// What a person's answer does to a question about a memory that contradicts a rule or a skill (`library-conflicts.mjs` makes them), and how a rule's proposal decided elsewhere closes its
// record. The records are the cleanup's conflict records (`conflicts.mjs`) of a second kind: `kind` is `rule` or `skill` (absent or `memory` is a pair of memories), `a` is the memory, `b`
// the passage of the rule or skill it contradicts (`{ id: "<rule target | skill name>", text, type, date, tags: [] }`), and
//
//   rule:  { target, proposal, before, after }    the proposal the cleanup opened through the skills service, the same path as `propose_rule_change`
//   skill: { scope, name, oldText, newText }       `scope` is `library` (the person's own skill) or `team` (the group archive's questions only: its administrators answer them)
//
// Answers (`answer.kind`):
//   rule   `update_rule`   the proposal is approved: the rule changes as any approved proposal does (its lint, one commit, an undo in the library's history);
//          `memory_wrong`  the proposal is refused and the memory is INVALIDATED, never deleted, as a settled record with an undo (`source: "rule"`);
//   skill  `update_skill`  the skill is edited through the skills service (its lint, one commit that its history undoes) and the memory is confirmed;
//          `memory_wrong`  the memory is invalidated as above (`source: "skill"`);
//          `both`         both hold: the memory is confirmed and nothing else changes;
//   both   `later`         nothing changes and the question moves to the end of its group.
// A proposal decided on the Skills page closes its record the same way, at the next look (`reconcileRuleRecords`): approved is `update_rule`, refused is `memory_wrong`.

/** `expose`: the message is the gate's own and safe to show the person, unlike an upstream error's. */
const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

export const LIBRARY_ANSWER_KINDS = Object.freeze({ rule: ["update_rule", "memory_wrong", "both", "later"], skill: ["update_skill", "memory_wrong", "both", "later"] });

/**
 * The answers a record takes. One whose rule or skill was changed after the memory was recorded (`sourceNewer`) carries no rewrite and no proposal, since the text is likelier to be
 * right: there is nothing to approve or apply, so `update_rule` and `update_skill` are not offered, only that the memory is out of date, that both hold, or later. A rule with a proposal
 * has no `both`: deciding the proposal is the answer.
 */
export function answersOf(record) {
  const kind = kindOf(record);
  if (kind === "rule") return record.rule?.proposal ? ["update_rule", "memory_wrong", "later"] : ["memory_wrong", "both", "later"];
  if (kind === "skill") return record.skill?.newText ? ["update_skill", "memory_wrong", "both", "later"] : ["memory_wrong", "both", "later"];
  return [];
}

/** `memory`, `rule` or `skill`: what a conflict record is about. A record written before the kinds existed is a pair of memories. */
export const kindOf = (record) => (record.kind === "rule" || record.kind === "skill" ? record.kind : "memory");

const stamp = (now) => new Date(now()).toISOString();

async function invalidate(call, memoryId, reason) {
  try {
    await call("PATCH", `/memories/${encodeURIComponent(memoryId)}`, { body: { state: "invalidated", reason } });
  } catch (err) {
    if (err.status !== 404) throw err;
  }
}

/** The memory is settled as wrong: invalidated with its reason, and the record is a settled one the Maintenance tab lists with an undo. */
async function settleMemoryWrong({ store, call, bank, record, reason, now, by }) {
  await invalidate(call, record.a.id, reason);
  const at = stamp(now);
  store.update(bank, (data) => {
    const r = data.records[record.id];
    r.state = "settled";
    r.settled = { invalidated: record.a.id, reason, at, ...(by ? { by } : {}) };
    r.updatedAt = at;
  }, new Date(now()));
}

/** What the library's refusal of an edit or a decision says to the person: a 422, never a 5xx, with the reasons the lint gave. */
const refusal = (err, what) => (err.status >= 400 && err.status < 500 ? httpError(422, `${what}: ${err.message}`) : httpError(502, `${what}: the skills service could not carry it out, nothing was closed`));

/**
 * Carries out the answer of `answer.kind` to an open rule or skill record. `library` is the gate's client of the skills service (`library-client.mjs`).
 * Throws an error with the HTTP `status` the gate answers: 400 for an answer the record does not take, 409 when its proposal was decided elsewhere (the record is closed first), 422 when
 * the skills service refused the change, 502 when it could not be reached.
 */
export async function answerLibraryConflict({ store, call, bank, record, answer, library, by = null, now = Date.now }) {
  const kind = kindOf(record);
  const takes = answersOf(record);
  if (!takes.includes(answer.kind)) throw httpError(400, `an answer to this question about a ${kind} is ${takes.join(", ")}`);
  const at = stamp(now);
  const close = (extra = {}) => store.update(bank, (data) => {
    const r = data.records[record.id];
    r.state = "answered";
    r.answer = { kind: answer.kind, at, by, ...extra };
    r.updatedAt = at;
  }, new Date(now()));

  if (answer.kind === "later") {
    store.update(bank, (data) => {
      data.records[record.id].deferredAt = at;
      data.records[record.id].updatedAt = at;
    }, new Date(now()));
    return;
  }
  if (!library) throw httpError(502, "this installation has no skills service to carry the answer out");
  const who = by ? ` by ${by}` : "";

  if (kind === "rule" && !record.rule.proposal) {
    // The rule was changed after the memory was recorded: no proposal to decide. The memory is out of date, or both hold.
    if (answer.kind === "both") {
      store.update(bank, (data) => {
        data.confirmed[record.a.id] ??= { at, by, conflict: record.id };
      }, new Date(now()));
      return close();
    }
    return settleMemoryWrong({ store, call, bank, record, reason: `answered${who}: the rule ${record.rule.target} was changed after memory ${record.a.id} was recorded, so the memory is out of date`.slice(0, 500), now, by });
  }
  if (kind === "rule") {
    const id = record.rule.proposal;
    const decision = answer.kind === "update_rule" ? "approve" : "refuse";
    try {
      await library.decide(bank, id, decision, `answered${who}, in answer to a memory that contradicts the rule`);
    } catch (err) {
      // Decided elsewhere meanwhile: the record follows the proposal, and this answer finds it closed.
      if (err.status === 400 || err.status === 404) {
        const closed = await reconcileRuleRecords({ store, call, bank, library, now, only: record.id });
        if (closed > 0) throw httpError(409, "this question was already answered on the rules page");
      }
      throw refusal(err, "the proposal could not be decided");
    }
    if (decision === "approve") return close({ proposal: id });
    return settleMemoryWrong({ store, call, bank, record, reason: `answered${who}: the person kept the rule, so memory ${record.a.id} no longer holds`.slice(0, 500), now, by });
  }

  // kind === "skill"
  if (answer.kind === "update_skill") {
    const { scope, name, oldText, newText } = record.skill;
    const why = `answered${who}: a memory recorded ${String(record.a.date ?? "").slice(0, 10) || "earlier"} says otherwise`;
    let done;
    try {
      done = scope === "team" ? await library.editTeamSkill(name, { oldText, newText, why, by: by ?? "administrator" }) : await library.editSkill(bank, name, { oldText, newText, why });
    } catch (err) {
      throw refusal(err, "the skill could not be changed");
    }
    store.update(bank, (data) => {
      data.confirmed[record.a.id] ??= { at, by, conflict: record.id };
    }, new Date(now()));
    return close({ scope, skill: name, commit: done?.commit ?? null });
  }
  if (answer.kind === "both") {
    store.update(bank, (data) => {
      data.confirmed[record.a.id] ??= { at, by, conflict: record.id };
    }, new Date(now()));
    return close();
  }
  return settleMemoryWrong({ store, call, bank, record, reason: `answered${who}: the person kept the skill ${record.skill.name}, so memory ${record.a.id} no longer holds`.slice(0, 500), now, by });
}

/**
 * Closes the open rule records whose proposal was decided on the Skills page: approved closes the record as answered, refused invalidates the memory (a settled record, undoable) as a
 * `memory_wrong` answer would have. A proposal that cannot be read now leaves its record open. `only` limits it to one record. Returns how many records it closed.
 */
export async function reconcileRuleRecords({ store, call, bank, library, now = Date.now, only = null, log = () => {} }) {
  if (!library) return 0;
  const open = Object.values(store.read(bank).records).filter((r) => r.state === "open" && kindOf(r) === "rule" && r.rule.proposal && (only === null || r.id === only));
  let closed = 0;
  for (const record of open) {
    let proposal;
    try {
      proposal = await library.proposal(bank, record.rule.proposal);
    } catch (err) {
      if (err.status !== 404) log({ level: "warn", msg: "memory cleanup: a rule proposal could not be read", conflict: record.id, error: err.message });
      continue;
    }
    if (proposal?.state === "approved") {
      const at = stamp(now);
      store.update(bank, (data) => {
        const r = data.records[record.id];
        r.state = "answered";
        r.answer = { kind: "update_rule", at, by: proposal.decidedBy ?? null, proposal: proposal.id, via: "proposal" };
        r.updatedAt = at;
      }, new Date(now()));
      closed += 1;
    } else if (proposal?.state === "refused") {
      try {
        await settleMemoryWrong({ store, call, bank, record, reason: `the rule proposal ${proposal.id} was refused: the person kept the rule, so memory ${record.a.id} no longer holds`.slice(0, 500), now, by: proposal.decidedBy ?? null });
        closed += 1;
      } catch (err) {
        log({ level: "warn", msg: "memory cleanup: a refused rule proposal's memory could not be invalidated", conflict: record.id, error: err.message });
      }
    }
  }
  return closed;
}
