// The language of a place (docs/develop/servers/code.md, "Two languages"): what is written on a card, a pull request or a commit is in the language of
// the card, what a person is asked or told is in theirs. A card's is its project's `language` where one is set, else what its own words are
// written in, else what the project's other cards are, else English, and it is kept on the card so that a card never changes half way.
import { unmarked } from "./queue.mjs";

/**
 * Words that say little by themselves and much together. One that is also an English word (`per`, `come`, `do`, `is`) is left out of the other
 * languages: an English card must never be taken for theirs.
 */
const FUNCTION_WORDS = {
  en: "the and of to is are with for this that it be when should not from can as on an by have has which but must does",
  it: "il lo gli di del della delle dei nel nella che non con sono una uno è più quando deve questo questa anche dal alla degli sulla sul ma si senza ogni",
  fr: "le les des une est pas pour dans avec sur qui que ce cette sont doit ne aux du et quand",
  de: "der die das und ist nicht mit für auf ein eine den dem wenn soll werden von zu",
  es: "el los las una está para con por que del cuando debe esta este pero como más",
  pt: "os uma não para com que da dos das quando deve este esta mas são mais em",
  nl: "de het een en niet voor dat van wordt moet als op zijn",
};
const LANGUAGES = Object.entries(FUNCTION_WORDS).map(([tag, words]) => [tag, new Set(words.split(" "))]);
/** Fewer function words than this is too little to go by, and so is a second language with more than half as many. */
const ENOUGH = 2;
const RETRY_MS = 60_000;
const RECENT = 10;

/** The tag of the language `text` is written in, or null where its words do not say. Code, addresses and identifiers are no words of it. */
export function detectLanguage(text) {
  const prose = String(text ?? "")
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+|\bwww\.\S+/gi, " ")
    .replace(/\S*(?:[\p{L}\p{N}][-./_\\@#=][\p{L}\p{N}]|\p{Ll}\p{Lu}|\p{N})\S*/gu, " ")
    .toLowerCase();
  const words = prose.match(/[\p{L}]+/gu) ?? [];
  const [first, second] = LANGUAGES.map(([tag, known]) => [tag, words.filter((word) => known.has(word)).length]).sort((a, b) => b[1] - a[1]);
  return first[1] >= ENOUGH && first[1] >= 2 * second[1] ? first[0] : null;
}

/** What a language is called, in the language `of` names it in. */
export const languageName = (tag, of = "en") => new Intl.DisplayNames([of], { type: "language" }).of(tag);

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {{ id: string, language?: string }[]} deps.projects - `code.projects`.
 * @param {(installation: string) => { describeCard: (id: string) => Promise<{ title?: string, description?: string }> }} deps.tracker
 */
export function createLanguages({ store, projects, tracker, now = Date.now }) {
  const fixed = (project) => {
    const set = projects.find(({ id }) => id === project)?.language;
    return set && set !== "auto" ? set : null;
  };
  /** What most of the project's cards that said their own language are written in; the latest one's on a tie. */
  const recent = (project) => {
    const tags = Object.values(store.state.cards)
      .filter((card) => card.project === project && card.detected)
      .sort((a, b) => b.delegatedAt - a.delegatedAt)
      .slice(0, RECENT)
      .map((card) => card.language);
    const count = (tag) => tags.filter((each) => each === tag).length;
    return tags.reduce((best, tag) => (best === null || count(tag) > count(best) ? tag : best), null);
  };
  /** The language of a card not on the board yet, from its words: `{ language, detected }`. */
  const from = (project, words) => {
    const set = fixed(project);
    if (set) return { language: set, detected: false };
    const found = detectLanguage(`${words?.title ?? ""}\n${words?.description ?? ""}`);
    return { language: found ?? recent(project) ?? "en", detected: Boolean(found) };
  };
  /** The same, reading the card where its words are not at hand; null where the tracker does not answer, which decides nothing. */
  async function decide({ installation, project, id, words }) {
    if (fixed(project) || words) return from(project, words);
    try {
      return from(project, await tracker(installation).describeCard(id));
    } catch {
      return null;
    }
  }
  /** When each card the tracker did not give is read again. */
  const later = new Map();
  const of = (card) => card?.language ?? fixed(card?.project) ?? recent(card?.project) ?? "en";

  /** Whether anything was written, or waits to be, on the card at `key`: from then on it keeps the language it has. */
  const written = (key) => Object.keys(store.state.sent).some((entry) => entry.startsWith(`${key}/`)) || store.state.outbox.some((entry) => `${entry.installation}:${entry.card}` === key);

  /** Decides and keeps the language of the card at `key`: once, or again while its own words may still say better and nothing is written. */
  async function ensure(key) {
    const card = store.state.cards[key];
    if (card?.language && (card.detected || fixed(card.project) || written(key))) return card.language;
    if (!card || later.get(key) > now()) return of(card);
    const decided = await decide(card);
    if (!decided) {
      later.set(key, now() + RETRY_MS);
      return of(card);
    }
    later.delete(key);
    store.update((state) => Object.assign(state.cards[key] ?? {}, decided));
    return decided.language;
  }

  return {
    of,
    from,
    decide,
    ensure,
    /** The tick: the cards in hand that came with no language, one delegated before this among them. */
    async backfill() {
      // A ready card nobody took has nothing written on it, so there is nothing to read it for.
      for (const [key, card] of Object.entries(store.state.cards)) if (!card.language && card.state !== "done" && !unmarked(card)) await ensure(key);
    },
  };
}
