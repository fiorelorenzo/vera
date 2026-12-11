// LOR-522: how a password request reaches the person. The same transport the screen handoff uses
// (`handoff.mjs`): a gate of `kind: "password"` in the gate store, which the escalation service's own poller
// turns into a push (LOR-585). This adds nothing to that transport; it only creates the gate and closes it.
//
// LOR-672: the gate carries only the sentence that announces the request (its first paragraph is the push
// text). There is no link and no option: the person answers in the head's question card, which reads the
// request's facts from the service by the gate's id and posts the typed value back (`head-ask-route.mjs`).
import { gateBroker as defaultGateBroker } from "@assistant/harness-local/gate-broker.mjs";

export function createGateNotifier({ gateBroker = defaultGateBroker } = {}) {
  return {
    /** Creates the gate; throws when it cannot, so the request is cancelled rather than left unannounced. */
    async create({ question, userId = null }) {
      // `userId`: the person the request is for (LOR-637), so the gate is theirs to see and its push goes to them. Absent keeps the file as it was.
      const created = await gateBroker.create({ runId: null, kind: "password", question, options: [], ...(userId ? { userId } : {}) });
      return { gateId: created.gateId };
    },
    /** Closes the gate so it does not sit pending once the request is over. */
    async resolve({ gateId, text }) {
      try {
        await gateBroker.resolve({ gateId, resolution: text });
      } catch (e) {
        if (e?.code !== "ALREADY_RESOLVED") throw e; // closed already
      }
    },
  };
}
