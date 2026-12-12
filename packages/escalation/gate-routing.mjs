// LOR-585: which run a pending gate belongs to, and so where its push goes.
//
// Every gate in the store the gate broker keeps (`packages/harness-local/gate-broker.mjs`) was made
// by something that wants him to answer it: a dispatch worker's question or permission request
// (keyed by the dispatch run's identifier), or this service's own screen handoff and password
// request (no run). Nothing here is somebody else's session that he already sees elsewhere, so no
// gate is left unpushed; the only choice is which door it is delivered through:
//
//   - a dispatch run's: the run that recorded the gate, or the run named by the gate's `runId`.
//     Its conversation is returned so the push opens where he asked for the work, and the row says
//     whether the head's task panel can answer it (`headAnswerable`, LOR-598);
//   - the service's own: a gate with no run, or whose run this box no longer knows. It carries no
//     conversation and is answered in the head's question card (`gate-delivery.mjs`, `head-ask-route.mjs`).
//
// A dispatch run's choice or question in words is answered in its task panel only when the run has a conversation (`headAnswerable`);
// the question of a run with none is the question card's, like the service's own (LOR-1196).
/**
 * @param {object} deps
 * @param {() => Array<{ identifier: string, waitingOn?: object }>} deps.dispatchRuns - dispatch.mjs's `listRuns`
 * @param {(identifier: string) => string|null} deps.chatTargetOf - dispatch.mjs's reader of a run's conversation
 * @param {(identifier: string) => string|null} [deps.userOf] - dispatch.mjs's `runUserOf`: the user a run is stamped with (LOR-637)
 */
export function createGateRouting({ dispatchRuns, chatTargetOf, userOf = () => null }) {
  // The user a gate is for rides on the route only when there is one (a gate with no stamp is the owner's).
  const forUser = (routed, userId) => (userId ? { ...routed, userId } : routed);
  /**
   * `{ kind: "service" | "dispatch", conversationId, run }`. A dispatch row also says whether the
   * head can answer it (`headAnswerable`, LOR-598): a plain choice or a screen handoff, with
   * options to tap or a question on the run record the head answers in words, and whether the run's
   * record already holds this very gate (`held`).
   */
  return async function route(gate) {
    const runs = dispatchRuns();
    // A plan and an agent's own question carry what the panel shows in the gate itself (LOR-1117): they are the panel's whenever the run holds them.
    // A choice or a question in words is the panel's only when the run has a conversation to open it in: a run with none (started from the dispatch service,
    // LOR-1196) has the question card, which is where its question is asked and answered.
    const wordsOrOptions = (run) => gate.options.length > 0 || run.waitingOn?.kind === "question";
    const headAnswerable = (run) => gate.kind === "plan" || gate.kind === "ask" || (gate.kind === "handoff" && wordsOrOptions(run)) || (gate.kind === "gate" && chatTargetOf(run.identifier) != null && wordsOrOptions(run));
    // The run's person, else (a gate with no run) the person the gate itself was made for.
    const owner = (run, held) => forUser({ kind: "dispatch", run: run.identifier, conversationId: chatTargetOf(run.identifier) ?? null, headAnswerable: headAnswerable(run), held }, userOf(run.identifier) ?? gate.userId);

    // A run that recorded this very gate owns it, wherever the gate was made (LOR-598).
    const byGate = runs.find((r) => r.waitingOn?.gate?.id === gate.id);
    if (byGate) return owner(byGate, true);

    const byRun = gate.runId ? runs.find((r) => r.identifier === gate.runId) : null;
    if (byRun) return owner(byRun, false);

    return forUser({ kind: "service", run: null, conversationId: null }, gate.userId);
  };
}
