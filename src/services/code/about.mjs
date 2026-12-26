// What a question of Vera Code is about, as data beside its plain `question` (docs/develop/servers/code.md, "What a question carries"): the head draws
// it and says its codes in the person's language. Words a run or a tracker wrote are made plain and bounded here, and an address is only ever
// one the service holds.
import { ABOUT_VERSION, plainText } from "../../shared/question.mjs";

export const TITLE_MAX = 120;
export const SUMMARY_MAX = 300;
/** A card's own title is given whole; this only bounds what no title should be. */
const CARD_TITLE_MAX = 500;

export const refOf = (card) => card.identifier ?? card.id;

/** The run's short name of its change, else the card's own title, whole. */
export const titleOf = (card) => plainText(card.change?.title, TITLE_MAX) ?? plainText(card.title, CARD_TITLE_MAX) ?? refOf(card);

/** The card as the tracker gives it; empty where it does not answer, which holds no question back. */
export const cardRead = (tracker, card) =>
  Promise.resolve()
    .then(() => tracker(card.installation).describeCard(card.id))
    .catch(() => ({}));

const SENTENCE_MAX = 160;
/** What a card says it is about: its first sentence, only where that is one short sentence of plain text. */
export function firstSentence(description) {
  const [sentence] = String(description ?? "").trim().split("\n")[0].trim().split(/(?<=[.!?])\s+/);
  return /^[^#>*+|-].*[.!?]$/.test(sentence) && plainText(sentence, SENTENCE_MAX) === sentence ? sentence : undefined;
}

/** The same question, put again: for one that expired while questions of Vera Code still did. */
export const askAgain = (questions, { question, options, form, userId }) => questions.create({ question, options, form: form ?? { code: true }, ...(userId ? { userId } : {}) });

/** What was recorded of the change at its handoff, as facts. */
export function changeFacts(change) {
  const facts = [];
  if (Number.isInteger(change?.files)) facts.push({ type: "size", files: change.files, additions: change.additions, deletions: change.deletions });
  if (Number.isInteger(change?.passed)) facts.push({ type: "checks", passed: change.passed, failed: change.failed });
  return facts;
}

/**
 * @param {object} given - `links` as `[type, url]`, dropped where the service holds none; `answers` as `[value, consequence?, text?]`, the
 *   value being the option the service reads and, being the action, its own label unless `label` says it plain.
 */
export function makeAbout({ kind, title, summary, card, facts = [], links = [], answers = [] }) {
  return {
    v: ABOUT_VERSION,
    kind,
    title,
    ...(summary ? { summary } : {}),
    ...(card ? { card } : {}),
    facts,
    links: links.filter(([, url]) => typeof url === "string" && url.startsWith("https://") && url.length <= 2000).map(([type, url]) => ({ type, url })),
    answers: answers.map(({ value, label = value, consequence, text }) => ({ value, label, ...(consequence ? { consequence } : {}), ...(text ? { text } : {}) })),
  };
}
