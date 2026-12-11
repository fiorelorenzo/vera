// What a translation of a worker's report needs apart from the model call (`provider-gateway.mjs` makes that): the language tag, the check that a text is
// already in its target language, the check that a model's answer is a translation and not a remark about one, and the prompt.
//
// `translate` never throws: every failure resolves to the original text, because LOR-460 exists to keep translation from ever standing between a worker and the
// line it is about to post. The model of a translation is the one the tenant configured (`models.services.translation`).

// A hung-provider guard, not a length limit: past it the caller posts the untranslated original, which is complete, so a stuck provider costs the language and
// never the content. Measured 2026-09-29: a 9.5k-character report takes 8 to 28s to translate.
export const TRANSLATE_TIMEOUT_MS = 60_000;

/** Reduces a BCP 47 tag to its lowercased primary subtag. */
export function primaryLocale(locale) {
  return String(locale ?? "en").toLowerCase().split("-")[0];
}

const STOPWORDS = {
  it: "il lo la i gli le un una uno di del dello della dei degli delle che è e in per con non sono come nel nella nei al alla ai più ha hanno questo questa dopo anche ma se si da su".split(" "),
  en: "the of and is to in that it for with as was on are by this be from or an at not have has".split(" "),
};
const wordsOf = (text) => String(text).toLowerCase().match(/[\p{L}']+/gu) ?? [];
const ratio = (words, list) => (words.length ? words.filter((w) => list.includes(w)).length / words.length : 0);

/**
 * Whether `text` is already in the language of `tag`: a deterministic stopword count, for the languages a tenant uses (Italian; anything else answers false and is sent to the model). A report written in
 * the owner's language is not sent to a model at all: asked to translate it, a model answers with a remark about it ("the text is already in Italian") in place of it, or in front of it (LOR-1143).
 */
export function isAlreadyIn(tag, text) {
  if (tag !== "it") return false;
  const words = wordsOf(text);
  return words.length >= 12 && ratio(words, STOPWORDS.it) >= 0.15 && ratio(words, STOPWORDS.en) < 0.08;
}

/** A remark about the text, which is what a model says when it will not translate it. */
const META_OPENING = /^\s*(nota|note|ho già|il testo (è|e') già|questo testo è già|the text is already|this (text )?is already|already in|here is|here's|ecco la traduzione)(?![\p{L}])/iu;

/**
 * Whether `translated` can stand in for `original`: not empty, not far shorter than what it translates (a model that dropped the text and said something about it) and not opening with a remark
 * about it. The original is the complete text, so anything else keeps it.
 */
export function usableTranslation(original, translated) {
  const text = String(translated ?? "").trim();
  return text !== "" && text.length >= String(original ?? "").trim().length * 0.6 && !META_OPENING.test(text);
}

/** The system prompt every translation runs on, whichever provider answers it: `tag` is a primary language subtag. */
export function translationSystemPrompt(tag) {
  const languageName = new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;
  return [
    `Translate the user's message into ${languageName}.`,
    "Preserve verbatim any backtick-quoted code span or block, file path, Linear issue id (e.g. LOR-123), URL, and number.",
    "Reply with the translated text only: no commentary, no note, no preface, no surrounding quotes. If the message is already in that language, reply with it unchanged, word for word.",
  ].join(" ");
}
