// What a run may ask of the service while it works (docs/develop/servers/code.md, "What a run can do"): ask the owner, hand off, read its own card
// and put a link on it. The runner calls these for its run's host tools, under the run's claim; the run itself holds no tracker token. Each
// answers with the sentence the agent is given back.
import { cutMarked, plainText } from "../../shared/question.mjs";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { SUMMARY_MAX, TITLE_MAX, askAgain, cardRead, makeAbout, refOf, titleOf } from "./about.mjs";
import { appPath } from "../../shared/push-path.mjs";
import { languageName } from "./language.mjs";
import { add } from "./outbox.mjs";

const MAX_OPTIONS = 6;
const MAX_TEXT = 8000;
/** How often a handoff that names no `askTitle` or `askSummary` is sent back before the card's own words are used: work is never stuck on it. */
const UNNAMED_MAX = 2;

const text = (value, max = MAX_TEXT) => (typeof value === "string" ? cutMarked(value.trim(), max) : "");
const list = (value) => (Array.isArray(value) ? value.map((item) => text(item, 500)).filter(Boolean).slice(0, 20) : []);
const choices = (value) => list(value).map((option) => option.slice(0, 200)).slice(0, MAX_OPTIONS);

/** Whether `person` may answer the open question `ask` from the card: whom it was put to, or the installation's owner. */
export const mayAnswer = (ask, person, owner) => !ask.to || person === ask.to || person === owner?.toLowerCase();

/**
 * What a reply written on the card answers to the open question `ask`: its own words, and where they name one option and no other, in either
 * language, that option in the person's words ahead of them. The words go along, since the two lists may not be in one order.
 */
export function replyTo(ask, reply) {
  const plain = (value) => value.trim().replace(/[.!]+$/, "").toLowerCase();
  const named = new Set([ask.cardOptions, ask.options].flatMap((options) => (options ?? []).flatMap((option, index) => (plain(option) === plain(reply) ? [index] : []))));
  const option = named.size === 1 ? ask.options[[...named][0]] : undefined;
  if (option === undefined) return reply;
  return option === reply ? option : `${option}\n\nWritten on the card: ${reply}`;
}
const gone = { ok: false, say: "This run no longer holds its card: stop working." };

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {ReturnType<typeof import("./delivery.mjs").createDelivery>["handoff"]} deps.handoff
 * @param {(installation: string) => { describeCard: (id: string) => Promise<object> }} deps.tracker
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list" | "resolve">} deps.questions
 * @param {ReturnType<typeof import("./askee.mjs").createAskee>} deps.askee
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 */
export function createRunTools({ place, languages, appUrl, installations = [], owner, store, board, handoff, tracker, questions, askee, strings, now = Date.now }) {
  /** Says something on the card: in its agent session when it has one, else as a comment. */
  const tell = (claim, event, body, type) => board.say(claim, event, board.holds(claim)?.sessionId ? { kind: "activity", content: { type, body } } : { kind: "comment", body });

  /** The cards a question is being made for: two calls of one turn must not make two. */
  const asking = new Set();
  const PENDING = { ok: false, say: "Your question is already out. End your turn." };

  return {
    async ask(claim, input) {
      const card = board.holds(claim);
      if (!card) return gone;
      if (asking.has(claim.key) || (card.ask && card.ask.answer === undefined)) return PENDING;
      const question = text(input.question);
      if (!question) return { ok: false, say: "Ask a question: `question` is empty." };
      const context = text(input.context);
      const options = choices(input.options);
      const body = `${strings.asks(refOf(card), question)}${context ? `\n\n${context}` : ""}`;
      // Held from here on: two calls of one turn must not make two.
      asking.add(claim.key);
      // The card's session is read where the card lives: where its language is not the person's, the run says the same question in both.
      const tag = await languages.ensure(claim.key);
      const other = tag !== strings.tag;
      const cardQuestion = text(input.cardQuestion);
      const cardOptions = choices(input.cardOptions);
      const cardContext = text(input.cardContext);
      const both = other && Boolean(cardQuestion) && cardOptions.length === options.length && (!context || Boolean(cardContext));
      if (other && !both && !card.unsaid) {
        store.update((state) => (state.cards[claim.key].unsaid = true));
        asking.delete(claim.key);
        return { ok: false, say: `Not asked yet. The card is written in ${languageName(tag)}: ask again with \`cardQuestion\` and \`cardOptions\` too, and \`cardContext\` when you give a \`context\`: the same question, context and options in ${languageName(tag)}, the options as many and in the same order.` };
      }
      const whom = askee.of(card);
      if (!whom.userId) {
        asking.delete(claim.key);
        return { ok: false, say: "Not asked: this installation does not know the owner's account id (access.ownerUserId), so there is nobody to ask. End your run saying what you need." };
      }
      let gateId;
      try {
        const about = makeAbout({
          kind: "choice",
          title: titleOf(card),
          summary: plainText(question, 500),
          card: refOf(card),
          facts: [{ type: "run-stopped" }],
          links: [["card", (await cardRead(tracker, card)).url]],
          // Each is its own label: made plain, `> 10` and `< 10` would read the same.
          answers: options.map((value) => ({ value })),
        });
        ({ gateId } = await questions.create({ question: body, options, ...whom, form: { code: true, about } }));
      } finally {
        asking.delete(claim.key);
      }
      const to = (whom.forOwner ? owner : card.person)?.toLowerCase();
      if (!board.asked(claim, gateId, question, { options, ...(both ? { cardOptions } : {}), sessionId: card.sessionId, to, at: now() })) {
        // The claim went while the question was made: nobody would read its answer, so it leaves the phone.
        await questions.resolve({ gateId, resolution: strings.unanswered, closed: "withdrawn" });
        return gone;
      }
      store.update((state) => delete state.cards[claim.key].unsaid);
      const listed = (said, detail, among) => [said, detail, among.map((option) => `- ${option}`).join("\n")].filter(Boolean).join("\n\n");
      let session = body;
      if (both) session = listed(place(card).asks(refOf(card), cardQuestion), context ? cardContext : "", cardOptions);
      // A run that would not say it in the card's language: the session says where to read it, and nothing in another.
      else if (other) {
        // An issue of GitHub may be anybody's to read: it gets the address of Vera and nothing of the question's.
        const readByAnybody = installations.find(({ id }) => id === card.installation)?.tracker === "github";
        session = place(card).askedInVera(refOf(card), appUrl?.(readByAnybody ? "/" : appPath({ ask: gateId })));
      }
      tell(claim, `ask/${gateId}`, session, "elicitation");
      return { ok: true, say: "Sent. End your turn now: the answer comes as your next message, maybe hours from now." };
    },

    /** What the owner has answered since the last look: a parked card is queued again (`board.answered`). */
    async collectAnswers() {
      for (const gateId of store.state.withdrawn ?? []) {
        // Answered or pruned in the meantime: there is nothing left to close either way.
        await questions.resolve({ gateId, resolution: strings.withdrawn, closed: "withdrawn" }).catch(() => {});
        store.update((state) => (state.withdrawn = state.withdrawn.filter((each) => each !== gateId)));
      }
      const waiting = Object.entries(store.state.cards).filter(([, card]) => card.ask && card.ask.answer === undefined);
      if (!waiting.length) return;
      const { gates } = await questions.list({});
      for (const [key, card] of waiting) {
        const gate = gates.find((candidate) => candidate.id === card.ask.gate);
        // A gate that is gone was answered or expired long ago and pruned.
        if (gate && gate.status === "pending") continue;
        if (gate?.resolution === EXPIRED_RESOLUTION) {
          const { gateId } = await askAgain(questions, gate);
          store.update((state) => (state.cards[key].ask.gate = gateId));
          continue;
        }
        // What the run is told, not the person: a resolution the service wrote itself is put in the words of the card.
        board.answered(key, gate ? gate.resolution : place(card).unanswered);
      }
    },

    /** `observed` is the runner's own (`handoff.mjs`); `input` is the agent's account of the work, which proves nothing. */
    async handoff(claim, observed, input) {
      const held = board.holds(claim);
      if (!held) return gone;
      // Handing off would merge past the question and leave it on the phone, answered to nobody.
      if (asking.has(claim.key) || (held.ask && held.ask.answer === undefined)) return { ok: false, say: "Your question to the owner is not answered yet: end your turn and hand off after the answer." };
      const summary = text(input.summary);
      if (!summary) return { ok: false, say: "A handoff says what was done: `summary` is empty." };
      const unnamed = !plainText(input.askTitle, TITLE_MAX) || !plainText(input.askSummary, SUMMARY_MAX);
      if (unnamed && (held.unnamed ?? 0) < UNNAMED_MAX) {
        store.update((state) => (state.cards[claim.key].unnamed = (held.unnamed ?? 0) + 1));
        return { ok: false, say: `Not handed off yet. The person is asked about your change with your \`askTitle\` and \`askSummary\`: give both, written in ${strings.languageName}, then hand off again. \`askTitle\` names the change in a few words, \`askSummary\` says in one or two sentences what it does for them. No markup, no address.` };
      }
      const result = await handoff(claim, observed, input);
      if (!result) return gone;
      if (!result.ok) return { ok: false, say: `Not handed off yet. Do what is missing, then hand off again:\n${result.missing.map((line) => `- ${line}`).join("\n")}` };
      const sections = [
        [place(held).validation, list(input.validation)],
        [place(held).risks, list(input.risks)],
        [place(held).followups, list(input.followups)],
      ].filter(([, items]) => items.length);
      store.update((state) => {
        const card = state.cards[claim.key];
        delete card.ask;
        delete card.unnamed;
        // The claim is over, so the outbox is written directly.
        const body = [summary, ...sections.map(([title, items]) => `${title}\n${items.map((item) => `- ${item}`).join("\n")}`)].join("\n\n");
        add(state, { key: `${claim.key}/${card.run}/handoff`, installation: card.installation, card: card.id, sessionId: card.sessionId, ...(card.sessionId ? { kind: "activity", content: { type: "response", body } } : { kind: "comment", body }) }, now());
      });
      return { ok: true, say: "Handed off. The service delivers it from here: end your turn." };
    },

    /** The run cannot finish the card: the card says so and leaves the queue. */
    failed(claim, reason) {
      const card = board.holds(claim);
      if (!card) return false;
      tell(claim, "failed", place(card).failedRun(reason), "error");
      return board.release(claim);
    },

    async card(claim) {
      const card = board.holds(claim);
      if (!card) return gone;
      return { ok: true, say: JSON.stringify({ ...(await tracker(card.installation).describeCard(card.id)), ...card.words }) };
    },

    async link(claim, input) {
      const url = text(input.url, 2000);
      if (!/^https:\/\//.test(url)) return { ok: false, say: "A link is an https address." };
      return board.say(claim, `link/${url}`, { kind: "link", url, title: text(input.title, 200) || url }) ? { ok: true, say: "Linked on the card." } : gone;
    },
  };
}
