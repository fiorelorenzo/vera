// A plan a voice proposes before anything is written to the tracker (docs/servers/code.md, "In the chat"): the person sees its cards and answers
// one question, from the card in Vera or from the phone. Only on a yes are they created, beside a delegated card of theirs, whose team, project,
// milestone and repository labels they take, each with a label for its kind and one for its area.
import { notificationsIn } from "../notify/notifications.mjs";
import { plainText } from "../../shared/question.mjs";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { askAgain, makeAbout } from "./about.mjs";
import { idOf } from "./outbox.mjs";
import { CARD_KINDS, cardLabels, isArea } from "./card-labels.mjs";

export const MAX_PLAN_CARDS = 20;
/** A finished plan is forgotten after this; one still asked waits for its answer. */
const KEPT_MS = 30 * 24 * 3600_000;
const MAX_RETRY_MS = 3600_000;

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** Every card of a plan, each title short enough that the question shows them all. */
function listed(cards) {
  const room = Math.floor(3400 / cards.length);
  return cards.map(({ title }) => `- ${plainText(title, room) ?? "-"}`).join("\n");
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {(installation: string) => object} deps.tracker - `readSource` and `createIssue`.
 * @param {object[]} [deps.projects] - `code.projects`.
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list">} deps.questions
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(notice: { from: string, text: string }, email: string) => void} [deps.notify] - tells the person of a plan that could not be created.
 * @param {string} [deps.owner]
 */
export function createPlans({ store, tracker, projects = [], questions, strings, words = notificationsIn("en"), notify = () => {}, owner, now = Date.now, log = () => {} }) {
  const all = () => store.state.plans ?? {};
  const busy = new Set();
  const change = (id, fields) => store.update((state) => Object.assign(state.plans[id], fields));
  const projectOf = (id) => projects.find((project) => project.id === id);

  async function create(id, plan) {
    const to = tracker(plan.installation);
    const source = await to.readSource(plan.beside);
    for (const [index, card] of plan.cards.entries()) {
      if (plan.created?.[index]) continue;
      const made = await to.createIssue({
        // The same card of the same plan has the same id, so a retry after a lost answer makes no second one.
        id: idOf(`${id}/${index}`),
        teamId: source.teamId,
        title: card.title,
        description: card.description,
        priority: 3,
        labelIds: cardLabels(source, projectOf(plan.project), card).map((label) => label.id),
        ...(source.projectId ? { projectId: source.projectId } : {}),
        ...(source.milestoneId ? { projectMilestoneId: source.milestoneId } : {}),
      });
      plan = store.update((state) => {
        (state.plans[id].created ??= {})[index] = made.identifier;
        return state.plans[id];
      });
    }
    change(id, { status: "created" });
  }

  return {
    /**
     * `{ ok, say, plan? }`: the plan is put to the person who asked. Nothing is written to the tracker here.
     *
     * @param {{ email: string, userId?: string }} caller
     * @param {{ beside?: string, title?: string, cards?: { title: string, description: string, kind?: string, area?: string }[] }} input
     */
    async propose(caller, input) {
      const who = caller.email.toLowerCase();
      const beside = text(input.beside, 60).toLowerCase();
      const found = Object.values(store.state.cards).find((card) => (card.identifier ?? card.id).toLowerCase() === beside && (card.person ?? owner)?.toLowerCase() === who);
      if (!found) return { ok: false, say: "Name in `beside` one of your delegated cards: the new ones take its team and project." };
      const title = text(input.title, 200);
      const cards = (Array.isArray(input.cards) ? input.cards : [])
        .map((card) => ({ title: text(card?.title, 200), description: text(card?.description, 4000), kind: CARD_KINDS.includes(card?.kind) ? card.kind : undefined, area: text(card?.area, 60) }))
        .filter((card) => card.title);
      if (!title || !cards.length || cards.length > MAX_PLAN_CARDS) return { ok: false, say: `A plan has a title and from 1 to ${MAX_PLAN_CARDS} cards, each with a title.` };
      // A card that would get no area is refused now, with the names: after the yes there is nobody to ask.
      const source = await tracker(found.installation).readSource(found.id);
      const areas = source.teamLabels.filter(isArea);
      if (areas.length && !cards.every((card) => cardLabels(source, projectOf(found.project), card).some(isArea)))
        return { ok: false, say: `Name in each card's \`area\` one of the team's area labels: ${areas.map((label) => label.name).join(", ")}.` };
      const options = [strings.plan.create, strings.plan.drop];
      const about = makeAbout({
        kind: "plan",
        title: plainText(title, 200) ?? found.identifier ?? found.id,
        facts: [{ type: "cards", titles: cards.map((card) => plainText(card.title, 200) ?? "-") }],
        answers: [{ value: options[0], consequence: "cards-created" }, { value: options[1], consequence: "nothing-created" }],
      });
      // The cards follow the sentence: who reads only this text must see what they say yes to.
      const question = `${about.title}\n${strings.plan.question(cards.length)}\n\n${listed(cards)}`;
      const { gateId } = await questions.create({ question, options, form: { code: true, about }, ...(caller.userId ? { userId: caller.userId } : {}) });
      const plan = { gate: gateId, installation: found.installation, project: found.project, beside: found.id, title, cards, person: who, at: now(), status: "asking" };
      store.update((state) => {
        state.plans ??= {};
        for (const [old, { at }] of Object.entries(state.plans)) if (now() - at > KEPT_MS && state.plans[old].status !== "asking" && state.plans[old].status !== "creating") delete state.plans[old];
        state.plans[gateId] = plan;
      });
      return { ok: true, say: "The plan is put to the person as a question. Nothing is in the tracker until they say yes; do not ask them again.", plan };
    },

    /** What the service's tick does: the answers, and the cards the tracker did not take the first time. */
    async advance() {
      const open = Object.entries(all()).filter(([id, plan]) => (plan.status === "asking" || plan.status === "creating") && !(plan.notBefore > now()) && !busy.has(id));
      if (!open.length) return;
      const { gates } = await questions.list({});
      for (const [id, plan] of open) {
        busy.add(id);
        try {
          if (plan.status === "asking") {
            const gate = gates.find((candidate) => candidate.id === plan.gate);
            if (gate?.status === "pending") continue;
            if (gate?.resolution === EXPIRED_RESOLUTION) {
              change(id, { gate: (await askAgain(questions, gate)).gateId });
              continue;
            }
            // Anything but a yes leaves the tracker alone.
            const yes = gate && gate.resolution === gate.options[0];
            change(id, { status: yes ? "creating" : "dropped" });
            if (!yes) continue;
          }
          await create(id, all()[id]);
        } catch (error) {
          log({ level: "warn", msg: "plan not created", plan: id, error: error.message });
          if (error.kind === "permanent") {
            const { title, person } = all()[id];
            change(id, { status: "failed", error: error.message });
            notify(words.codeNotice({ kind: "planFailed", subject: title }), person);
          }
          else {
            const tries = (all()[id].tries ?? 0) + 1;
            change(id, { tries, notBefore: error.resetAt ?? now() + Math.min(MAX_RETRY_MS, 30_000 * 2 ** tries) });
          }
        } finally {
          busy.delete(id);
        }
      }
    },
  };
}
