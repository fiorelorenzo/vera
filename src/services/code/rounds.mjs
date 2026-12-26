// What brings a card back after its handoff (docs/develop/servers/code.md, "After the handoff"): a check that fails, a review that asks for changes or
// leaves an open thread, or the person's reply in the card's session. The service looks at each pull request it delivers, on a timer, and each
// look that finds something new queues one round of the same card: same branch, same session, told what happened. Nothing waits inside a run.
import { plainText } from "../../shared/question.mjs";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { changeFacts, makeAbout, refOf, titleOf } from "./about.mjs";
import { languageName } from "./language.mjs";
import { add } from "./outbox.mjs";

/** How often a pull request is looked at: one GraphQL request each. */
export const LOOK_EVERY_MS = 5 * 60_000;
export const ROUNDS = 3;
/** How long a card back with its run only to check its branch keeps its repository's turn. */
const HOLD_MS = 30 * 60_000;
const LOG_LINES = 60;
const TEXT = 2000;
const KEPT_SEEN = 500;
/** Who of a repository may start a round with a comment: on a public one anybody can write one. A bot never does, the runs' App among them. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const trusted = ({ author, authorAssociation }) => TRUSTED.has(authorAssociation) && author?.__typename !== "Bot";

/** Why a round starts, in the words of `book`: kept as `[sentence, ...what it names]`, since a comment and a question may be in two languages. */
const sayWhy = (why, book) => (typeof why === "string" ? why : why.map(([name, ...about]) => (typeof book.rounds[name] === "function" ? book.rounds[name](...about) : book.rounds[name])).join("; "));
const cut = (value) => (value.length > TEXT ? `${value.slice(0, TEXT)}…` : value);
const tail = (value) => value.trimEnd().split("\n").slice(-LOG_LINES).join("\n");

/** Whether a card with a pull request waits for somebody, so that a look at it cannot cross a merge being done. */
const waiting = (card) => card.state === "done" || (card.state === "delivering" && card.delivery.step === "merge" && Boolean(card.delivery.question));

const asksChanges = (review) => review.state === "CHANGES_REQUESTED" && trusted(review);
const standing = (pull) => pull.reviews.some(asksChanges);
/** What stands against a pull request, by name: a review that asks for changes, and an open thread, from who may review (`delivery.mjs`). */
export const objections = (pull) => [...pull.reviews.filter(asksChanges).map((review) => `review:${review.id}`), ...pull.threads.filter((thread) => !thread.resolved && thread.comments.some(trusted)).map((thread) => `thread:${thread.id}`)];

/**
 * What is new on the pull request: `{ seen, parts, why, reviewAsked }`, `parts` empty where nothing asks for a round. Failed checks are told once
 * every check has ended, so one push makes one round and not one for each check.
 */
export function newsOf(pull, known, strings) {
  const had = new Set(known);
  const seen = [];
  const parts = [];
  const why = [];
  // A review the run cannot withdraw stands through every later round, whatever starts it: the handoff passes with it and the merge is asked.
  const reviewAsked = standing(pull);
  const fresh = (id) => !had.has(id) && seen.push(id) > 0;

  if (!pull.checks.some((check) => check.pending)) {
    const failed = pull.checks.filter((check) => check.failed && fresh(`check:${pull.head}:${check.name}`));
    for (const check of failed) parts.push({ check, text: strings.failedCheck(check.name) });
    if (failed.length) why.push(["whyCheck", failed.map((check) => check.name).join(", ")]);
  }
  const reviews = pull.reviews.filter((review) => review.state === "CHANGES_REQUESTED" && trusted(review) && fresh(`review:${review.id}`));
  for (const review of reviews) parts.push({ text: strings.changesAsked(review.author.login, cut(review.body ?? "")) });
  if (reviews.length) {
    why.push(["whyReview", reviews.map((review) => review.author.login).join(", ")]);
  }
  let comments = 0;
  for (const thread of pull.threads.filter((thread) => !thread.resolved)) {
    for (const comment of thread.comments.filter((comment) => trusted(comment) && fresh(`comment:${comment.id}`))) {
      comments += 1;
      parts.push({ text: strings.comment(comment.author.login, comment.path, comment.line, cut(comment.body)) });
    }
  }
  if (comments) why.push(["whyComments", comments]);
  return { seen, parts, why, again: { code: reviews.length || comments ? "review" : "checks" }, reviewAsked };
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {(project: object) => ReturnType<typeof import("./github.mjs").createGitHub>} deps.github
 * @param {(installation: string) => { readCard: (id: string) => Promise<{ delegated: boolean, closed: boolean }> }} deps.tracker
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list">} deps.questions
 * @param {ReturnType<typeof import("./askee.mjs").createAskee>} deps.askee
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 */
export function createRounds({ place, store, board, projects, github, tracker, questions, askee, strings, now = Date.now, log = () => {} }) {
  const change = (key, make) => store.update((state) => make(state.cards[key], state));
  /** A "one more round?" that is moot leaves the phone, in the same write that forgets it. */
  const withdraw = (state, card) => card.pr?.waiting && (state.withdrawn ??= []).push(card.pr.waiting.gate);
  /** No more rounds come from this pull request. */
  const drop = (key) =>
    change(key, (card, state) => {
      withdraw(state, card);
      delete card.pr;
    });
  const tell = (state, card, key, event, body) => add(state, { key: `${key}/${card.run}/${event}`, installation: card.installation, card: card.id, sessionId: card.sessionId, ...(card.sessionId ? { kind: "activity", content: { type: "thought", body } } : { kind: "comment", body }) }, now());

  /**
   * Queues the card again with what happened, or asks once for more when its rounds are used up; `more` is the one the person just granted, counted
   * only when the round starts. False where the delivery has its answer and has not acted on it yet: the next look finds the same news.
   */
  async function round(key, news, more = 0) {
    const card = store.state.cards[key];
    const book = card && place(card);
    const words = book?.rounds;
    // Stopped by the person, or its pull request forgotten: nothing queues it again.
    if (!card?.pr || card.pr.stopped) return false;
    const project = projects.find(({ id }) => id === card.project);
    const fresh = await tracker(card.installation).readCard(card.id);
    // Taken back or closed since: it stays so.
    if (!project || !fresh.delegated || fresh.closed) return drop(key);
    const limit = project.rounds ?? ROUNDS;
    const done = card.pr.round ?? 0;
    const seen = [...(card.pr.seen ?? []), ...news.seen].slice(-KEPT_SEEN);
    const granted = (card.pr.granted ?? 0) + more;
    // What the next question says of why it is asked: a yes already given stays said until a yes, or a correction, answers it.
    const again = news.again && { ...news.again, yes: news.again.code !== "correction" && Boolean(news.again.yes || card.delivery?.yes || card.delivery?.reask || card.why?.yes) };
    // One made only to check the branch again (`delivery.mjs`) is none of the card's rounds.
    if (!news.free && done >= limit + granted) {
      if (card.pr.asked) {
        return change(key, (held, state) => {
          tell(state, held, key, "rounds-used", words.used(done, sayWhy(news.why, book)));
          withdraw(state, held);
          delete held.pr;
        });
      }
      const { userId } = askee.of(card);
      const options = [strings.answers.round, strings.answers.noRound];
      const about = makeAbout({
        kind: "round",
        title: titleOf(card),
        summary: card.change?.summary,
        card: refOf(card),
        facts: [...changeFacts(card.change), { type: "rounds", done }, { type: "reason", text: plainText(sayWhy(news.why, strings), 500) ?? "-" }],
        links: [["change", card.pr.url], ["card", card.change?.url]],
        answers: [{ value: options[0], consequence: "new-round" }, { value: options[1], consequence: "left-open" }],
      });
      const question = `${about.title}\n${plainText(strings.rounds.more(refOf(card), done, sayWhy(news.why, strings)), 1000)}`;
      const { gateId } = await questions.create({ question, options, form: { code: true, about }, ...(userId ? { userId } : {}) });
      return change(key, (held) => Object.assign(held.pr, { asked: true, seen, waiting: { gate: gateId, news: { ...news, again, seen: [] } } }));
    }
    // The question its delivery had open is about work that is changing now. One already answered is the delivery's to act on first.
    if (card.delivery?.question && card.delivery.question !== news.answered) {
      try {
        await questions.resolve({ gateId: card.delivery.question, resolution: strings.withdrawn, closed: "withdrawn" });
      } catch (error) {
        if (error.code !== "ALREADY_RESOLVED") throw error;
        change(key, (held) => (held.pr.lookAt = 0));
        return false;
      }
    }
    const logs = await Promise.all(
      news.parts.map(async ({ check, text }) => {
        if (!check) return text;
        // The end of the job's own log where the token may read it, else what the check says of itself.
        const said = check.job ? await github(project).jobLog(card.pr.repo, check.job).catch(() => "") : "";
        const last = tail(said || check.summary || "");
        return last ? `${text}\n\n\`\`\`\n${last}\n\`\`\`` : text;
      }),
    );
    return change(key, (held, state) => {
      // Stopped while the logs were read.
      if (!held.pr || held.pr.stopped) return false;
      const number = news.free ? done : done + 1;
      const free = (held.pr.free ?? 0) + (news.free ? 1 : 0);
      // The runner tells a round's words to a session it resumes by their number, which only grows.
      const turn = number + free;
      withdraw(state, held);
      held.pr = { ...held.pr, round: number, seen, granted, ...(free ? { free } : {}) };
      // Asked for a correction, or sent to check the branch, while "one more round?" was out: nobody answered that, so it may be asked again.
      if ((news.answered || news.free) && held.pr.waiting) delete held.pr.asked;
      delete held.pr.waiting;
      // A yes does not outlive the round: only the service's own check of the branch carries it, for the very commit it was given on.
      delete held.approved;
      delete held.reask;
      if (again) held.why = again;
      if (news.free) {
        if (news.approved) held.approved = news.approved;
        if (news.reask) held.reask = true;
        // One that had the repository's turn keeps it for a while (`delivery.mjs`), so that it does not come back to a base that moved again.
        if (held.delivery.turn) held.hold = { repo: held.delivery.repo.toLowerCase(), until: now() + HOLD_MS, queuedAt: held.delivery.queuedAt };
      } else delete held.updates;
      delete held.delivery;
      delete held.doneAt;
      delete held.notBefore;
      held.state = "queued";
      held.holder = held.pr.holder;
      held.session = held.pr.session;
      held.run = `${held.run.split("/r")[0]}/r${turn}`;
      held.followUp = { round: turn, reviewAsked: news.reviewAsked, text: words.told(held.pr.url, logs.join("\n\n"), { write: languageName(held.language ?? "en", book.tag), ask: languageName(strings.tag, book.tag) }) };
      tell(state, held, key, "round", news.free ? words.again(sayWhy(news.why, book)) : words.started(number, limit + granted, sayWhy(news.why, book)));
      return true;
    });
  }

  /** The answer to "one more round?": yes grants one. */
  async function answered(key) {
    const { gate, news, lookAt } = store.state.cards[key].pr.waiting;
    const found = (await questions.list({})).gates.find((candidate) => candidate.id === gate);
    if (found?.status === "pending") {
      // It has no end of its own: a pull request merged or closed by a person takes it away.
      if (lookAt > now()) return;
      change(key, (held) => (held.pr.waiting.lookAt = now() + LOOK_EVERY_MS));
      const card = store.state.cards[key];
      const project = projects.find(({ id }) => id === card.project);
      const pull = project && (await github(project).watch(card.pr.repo, card.pr.number));
      if (pull?.open) return;
      if (pull?.merged) change(key, (held) => (held.merged = true));
      return drop(key);
    }
    if (!found || found.resolution === EXPIRED_RESOLUTION) {
      // Nobody said no: it is asked again.
      change(key, (held) => delete held.pr.asked);
      return void (await round(key, news));
    }
    if (found.resolution !== found.options[0]) return drop(key);
    // The question stays on the card until the round starts, so one that cannot start now is tried again.
    await round(key, news, 1);
  }

  async function look(key) {
    const card = store.state.cards[key];
    const project = projects.find(({ id }) => id === card.project);
    if (!project) return drop(key);
    const pull = await github(project).watch(card.pr.repo, card.pr.number);
    if (!pull.open) {
      // Merged by a person: as much on the base branch as a merge of the delivery's.
      if (pull.merged) change(key, (held) => (held.merged = true));
      return drop(key);
    }
    const news = newsOf(pull, card.pr.seen ?? [], place(card).rounds);
    if (news.parts.length) await round(key, news);
  }

  /**
   * Starts a card over (`board.rework`), after reading its pull request once: one a person merged since the last look is on the base branch, and is
   * not started over. `"later"` where GitHub does not answer, and the next look tries again.
   *
   * @returns {Promise<"restarted" | "merged" | "later" | null>}
   */
  async function rework(key) {
    const card = store.state.cards[key];
    if (!card) return null;
    const open = card.pr ?? card.delivery;
    const project = projects.find(({ id }) => id === card.project);
    if (project && open?.number && !card.merged && !open.merged) {
      try {
        if ((await github(project).pull(open.repo, open.number)).merged) change(key, (held) => (held.merged = true));
      } catch (error) {
        log({ level: "warn", msg: "pull request not read, the card is started over later", card: key, error: error.message });
        change(key, (held) => (held.rework = { after: now() + LOOK_EVERY_MS }));
        return "later";
      }
    }
    return board.rework(key);
  }

  /** A card started over has its earlier pull request closed with a sentence, and then told where the new one is. */
  async function replaced(key) {
    const card = store.state.cards[key];
    const project = projects.find(({ id }) => id === card.project);
    if (!project) return;
    const api = github(project);
    const words = place(card).rounds;
    const set = (index, fields) => change(key, (held) => Object.assign(held.replaced[index], fields));
    for (const [index, old] of card.replaced.entries()) {
      if (old.after > now() || (old.closed && old.linked)) continue;
      try {
        const repo = old.repo ?? project.repos[0].repo;
        if (!old.number) {
          const { pull } = await api.facts(repo, old.branch, project.repos[0].branch);
          if (!pull) {
            set(index, { closed: true, linked: true });
            continue;
          }
          set(index, { repo, number: pull.number, url: pull.url });
          Object.assign(old, { repo, number: pull.number, url: pull.url });
        }
        if (!old.closed) {
          // One already merged or closed is left as it is: nothing is said on it.
          if (!(await api.close(old.repo, old.number, words.replaced))) set(index, { linked: true });
          set(index, { closed: true });
        }
        const next = card.pr?.url ?? card.delivery?.url;
        if (next && next !== old.url && !store.state.cards[key].replaced[index].linked) {
          await api.comment(old.repo, old.number, words.replacedBy(next));
          set(index, { linked: true });
        }
      } catch (error) {
        set(index, { after: now() + LOOK_EVERY_MS });
        log({ level: "warn", msg: "earlier pull request not closed", card: key, error: error.message });
      }
    }
  }

  return {
    rework,

    /**
     * The person, asked to merge, wants something changed first: a round with their words. They asked for it, so it is not counted against the
     * limit. False where the card can no longer go back to its run.
     */
    async correct(key, gate, text) {
      const card = store.state.cards[key];
      const project = projects.find((each) => each.id === card.project);
      if (!project || !card.pr || card.pr.stopped) return false;
      const pull = await github(project).watch(card.pr.repo, card.pr.number);
      if (!pull.open) return false;
      const more = Math.max(0, (card.pr.round ?? 0) + 1 - (project.rounds ?? ROUNDS) - (card.pr.granted ?? 0));
      const news = { seen: [`correction:${gate}`], parts: [{ text: place(card).rounds.corrected(cut(text)) }], why: [["whyCorrection"]], again: { code: "correction", words: plainText(text, 120) ?? "-" }, reviewAsked: standing(pull), answered: gate };
      return (await round(key, news, more)) === true;
    },

    /**
     * The delivery cannot merge what passed as it is (`delivery.mjs`): a round with what happened, counted like any other. False where none
     * starts now: the rounds are used up and the person is asked for one more, or the card was taken back.
     */
    async back(key, news) {
      return (await round(key, news)) === true;
    },

    /** The person's reply in the card's session: a round, when the card has a pull request waiting. False where it has none. */
    async reply(key, id, text) {
      const card = store.state.cards[key];
      if (!card?.pr || card.pr.stopped || !waiting(card) || card.pr.waiting || (card.pr.seen ?? []).includes(`reply:${id}`)) return false;
      const project = projects.find((each) => each.id === card.project);
      if (!project) return false;
      const pull = await github(project).watch(card.pr.repo, card.pr.number);
      if (!pull.open) return false;
      return (await round(key, { seen: [`reply:${id}`], parts: [{ text: place(card).rounds.replied(cut(text)) }], why: [["whyReply"]], again: { code: "reply" }, reviewAsked: standing(pull) })) !== false;
    },

    /** Each pull request that is due a look. */
    async advance() {
      for (const [key, card] of Object.entries(store.state.cards)) {
        if (card.rework && !(card.rework.after > now())) {
          const outcome = await rework(key);
          if (outcome !== "later") {
            change(key, (held, state) => {
              delete held.rework;
              tell(state, held, key, "rework", outcome === "merged" ? place(held).intake.tooLate : place(held).intake.restarted);
            });
          }
          continue;
        }
        if (card.replaced?.some((old) => !old.closed || !old.linked)) await replaced(key);
        if (!card.pr || card.pr.stopped || !waiting(card) || card.pr.lookAt > now()) continue;
        try {
          if (card.pr.waiting) await answered(key);
          else {
            change(key, (held) => (held.pr.lookAt = now() + LOOK_EVERY_MS));
            await look(key);
          }
        } catch (error) {
          log({ level: "warn", msg: "pull request not looked at", card: key, error: error.message });
        }
      }
    },
  };
}
