// What happens to a card whose handoff passed (docs/servers/code.md, "Delivery"): merge, preview and production, each `auto`, `ask` or `never`
// as the project says, done by the service with the project's token. Every step is written down before the next, and every action can be
// repeated: a restart half way finishes the delivery and merges, tags or dispatches nothing twice.
import { add } from "./outbox.mjs";

const STEPS = ["merge", "preview", "production"];
const RETRY_MS = 60_000;

/** A refusal GitHub will repeat, as opposed to an outage or a spent limit. */
const isFinal = (error) => error.status >= 400 && error.status < 500 && error.status !== 429 && !/rate limit/i.test(error.message);

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {(project: object) => ReturnType<typeof import("./github.mjs").createGitHub>} deps.github
 * @param {ReturnType<typeof import("./handoff.mjs").createHandoffGate>} deps.gate
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list">} deps.questions
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 */
export function createDelivery({ store, board, projects, github, gate, questions, strings, now = Date.now, log = () => {} }) {
  const projectOf = (id) => projects.find((project) => project.id === id);

  /** Changes a card's delivery and, with `say`, owes the tracker a comment about it, in one write. */
  const record = (key, change, say) =>
    store.update((state) => {
      const card = state.cards[key];
      if (say) add(state, { key: `${key}/${card.run}/delivery/${say.about}`, installation: card.installation, card: card.id, kind: "comment", body: say.body }, now());
      change(card.delivery, card);
    });
  const next = (key, step, say) =>
    record(
      key,
      (delivery, card) => {
        const following = STEPS[STEPS.indexOf(step) + 1];
        if (following) {
          delivery.step = following;
          delete delivery.question;
          delete delivery.since;
        } else {
          card.state = "done";
          card.doneAt = now();
        }
      },
      say,
    );
  const stop = (key, say) => record(key, (_delivery, card) => Object.assign(card, { state: "done", doneAt: now() }), say);

  /** "yes", "no", or null while nobody answered. One question per step, found again by its text after a crash between asking and writing it down. */
  async function answer(key, delivery, question) {
    const { gates } = await questions.list({});
    const asked = delivery.question ? gates.find((g) => g.id === delivery.question) : gates.find((g) => g.question === question && Date.parse(g.createdAt) >= delivery.startedAt);
    if (!asked) {
      const { gateId } = await questions.create({ question, options: [strings.yes, strings.no] });
      record(key, (stored) => (stored.question = gateId));
      return null;
    }
    if (delivery.question !== asked.id) record(key, (stored) => (stored.question = asked.id));
    if (asked.status === "pending") return null;
    return asked.resolution === strings.yes ? "yes" : "no";
  }

  const ACTIONS = {
    async merge({ key, delivery, api, project }) {
      const pull = await api.pull(delivery.repo, delivery.number);
      // Merged by an earlier life of this step, or by a person: the commit that was merged is the one to deliver.
      const merged = pull.merged ? pull.mergeSha : await api.merge(delivery.repo, delivery.number, delivery.sha, project.delivery.method);
      record(key, (stored) => (stored.merged = merged));
      return strings.merged(delivery.url);
    },
    async branch({ delivery, api }, name) {
      await api.setBranch(delivery.repo, name, delivery.merged);
      return strings.branchMoved(name);
    },
    async tag({ key, delivery, api }, pattern) {
      // Named once and kept: a retry on another day tags the same name.
      const name = delivery.tag ?? pattern.replace("{sha}", delivery.merged.slice(0, 7)).replace("{date}", new Date(now()).toISOString().slice(0, 10));
      record(key, (stored) => (stored.tag = name));
      await api.tag(delivery.repo, name, delivery.merged);
      return strings.tagged(name);
    },
    async workflow({ key, delivery, api }, file) {
      // A dispatch has no name to repeat it under: the time it was first tried says which runs are already its own.
      const since = delivery.since;
      if (!since) record(key, (stored) => (stored.since = new Date(now()).toISOString()));
      if (!(since && (await api.dispatched(delivery.repo, file, delivery.base, since)))) await api.dispatch(delivery.repo, file, delivery.base);
      return strings.dispatched(file);
    },
  };

  async function advance(key) {
    const card = store.state.cards[key];
    const delivery = card.delivery;
    const project = projectOf(card.project);
    if (!project) return;
    const { step } = delivery;
    const mode = step === "merge" ? project.delivery.merge : project.delivery[step].mode;
    const [kind, target] = step === "merge" ? ["merge"] : project.delivery[step].trigger.split(/:(.*)/s);
    // Nothing to do at this step: no trigger, or the preview is the pull request's own.
    if (kind === "none" || kind === "pr") return next(key, step);
    if (mode === "never") return step === "merge" ? stop(key, { about: "merge", body: strings.leftToMerge(delivery.url) }) : next(key, step);
    if (mode === "ask") {
      const said = await answer(key, delivery, strings.question[step](card.identifier ?? card.id, delivery.url));
      if (said === null) return;
      if (said === "no") {
        const say = { about: step, body: strings.declined[step] };
        return step === "merge" ? stop(key, say) : next(key, step, say);
      }
    }
    try {
      const body = await ACTIONS[kind]({ key, delivery: store.state.cards[key].delivery, api: github(project), project }, target);
      next(key, step, { about: step, body });
    } catch (error) {
      log({ level: "warn", msg: "delivery step failed", card: key, step, error: error.message });
      if (isFinal(error)) stop(key, { about: step, body: strings.failed[step](error.message) });
      else record(key, (stored) => (stored.notBefore = now() + RETRY_MS));
    }
  }

  return {
    /**
     * A run says it is done. What the gate finds missing goes back to it and the claim stays; a handoff that passes ends the claim and
     * starts the delivery.
     *
     * @param {object} claim - as `board.assign` gave it.
     * @param {object} run - what the runner observed (`handoff.mjs`), and `repo` when the project has several.
     * @returns {Promise<{ ok: boolean, missing: string[] } | null>} null when the claim is no longer the runner's.
     */
    async handoff(claim, run) {
      const card = board.holds(claim);
      if (!card) return null;
      const project = projectOf(card.project);
      const repo = project && (run.repo ? project.repos.find((r) => r.repo === run.repo) : project.repos[0]);
      if (!repo) return { ok: false, missing: ["The card's repository is not one of a project of Vera Code."] };
      const { ok, missing, pull } = await gate.check({ project, repo, branch: card.branch, run });
      if (!ok) return { ok, missing };
      const taken = board.handOff(claim, { step: "merge", repo: repo.repo, base: repo.branch, number: pull.number, url: pull.url, sha: run.head, startedAt: now() });
      return taken ? { ok, missing } : null;
    },

    /** One step of each card being delivered. */
    async advance() {
      for (const [key, card] of Object.entries(store.state.cards)) {
        if (card.state !== "delivering" || card.delivery.notBefore > now()) continue;
        try {
          await advance(key);
        } catch (error) {
          log({ level: "warn", msg: "delivery not advanced", card: key, error: error.message });
        }
      }
    },
  };
}
