// What is left of `code_plan`, which `plan_propose` replaced (docs/develop/servers/planning.md): the plans it had put to a person are
// finished here as it would have, so that no yes is lost in the update. Nothing adds one, and once the last is settled the
// board keeps no trace of them.
import { fileBeside } from "./card-labels.mjs";
import { idOf } from "./outbox.mjs";

const MAX_RETRY_MS = 3600_000;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {(installation: string) => object} deps.tracker - `readSource` and `createIssue`.
 * @param {object[]} [deps.projects] - `code.projects`.
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "list">} deps.questions
 * @param {(plan: { title: string, person: string }) => void} deps.failed - the tracker refused its cards for good.
 */
export function createOldPlans({ store, tracker, projects = [], questions, failed, now = Date.now, log = () => {} }) {
  const settled = (id) =>
    store.update((state) => {
      delete state.plans[id];
      if (!Object.keys(state.plans).length) delete state.plans;
    });

  async function create(id) {
    const plan = store.state.plans[id];
    const to = tracker(plan.installation);
    const project = projects.find((each) => each.id === plan.project);
    for (const [index, card] of plan.cards.entries()) {
      if (plan.created?.[index]) continue;
      // The same name `code_plan` gave the card, so one it had made before the update is not made again.
      const made = await fileBeside(to, project, plan.beside, idOf(`${id}/${index}`), card);
      store.update((state) => ((state.plans[id].created ??= {})[index] = made.identifier));
    }
    settled(id);
  }

  return {
    /** What the service's tick does, until there is none left. */
    async advance() {
      for (const [id, plan] of Object.entries(store.state.plans ?? {})) {
        if (plan.status !== "asking" && plan.status !== "creating") {
          settled(id);
          continue;
        }
        if (plan.notBefore > now()) continue;
        try {
          if (plan.status === "asking") {
            const { gates: [gate], unreadable } = await questions.list({ gateId: plan.gate });
            if (gate?.status === "pending" || (!gate && unreadable?.length)) continue;
            // Anything but a yes leaves the tracker alone.
            if (!gate || gate.closed || gate.resolution !== gate.options[0]) {
              settled(id);
              continue;
            }
            store.update((state) => (state.plans[id].status = "creating"));
          }
          await create(id);
        } catch (error) {
          log({ level: "warn", msg: "plan not created", plan: id, error: error.message });
          if (error.kind === "permanent") {
            settled(id);
            failed(plan);
          } else {
            const tries = (plan.tries ?? 0) + 1;
            store.update((state) => Object.assign(state.plans[id], { tries, notBefore: error.resetAt ?? now() + Math.min(MAX_RETRY_MS, 30_000 * 2 ** tries) }));
          }
        }
      }
    },
  };
}
