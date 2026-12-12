// Whether a skill an automatic writer is about to create says what a skill its person's agents already get says (LOR-929). A coding agent
// that did not look first writes `speeding-up-ci-runs` next to `speeding-up-slow-ci`, and two skills of one subject load into every session
// and drift apart. The check is deterministic and explainable, not a judgement: the significant words of the name and of the description are
// compared, and it names the skills that share enough of them so the writer can improve one of those or say how its own differs.
//
// Significant words: lowercase letters, split on anything else, without the fixed stopwords (grammar, and the words every skill description
// uses: `use`, `when`, `skill`), each cut by a light fixed suffix strip so `speeding`, `speed` and `speeds` are one word. A description's
// `Not for ...` clause names another subject on purpose, so it is left out.
//
// A pair is flagged when either holds:
//   - names: they share at least NAME_MIN_SHARED significant words and those are more than half of the shorter name's;
//   - descriptions: they share at least DESCRIPTION_MIN_SHARED significant words and those are more than half of the shorter description's
//     set (the shorter one, so a long description cannot hide a short skill's whole subject).
// Measured on the owner's real library of 70 skills (2,415 pairs): these thresholds flag four pairs, the three `sandbox-*` skills that are
// split on purpose (a writer that means that says so with `distinct_from`) and `filing-linear-issues` with `linear-pm`, which really
// overlap. A pair that only points at the other (`improving-skills` names `using-long-term-memory` as where a preference goes) shares
// exactly half of the shorter description's words and stays unflagged; a lower ratio flags it, and so a family of unrelated cloudflare skills.

export const NAME_MIN_SHARED = 2;
export const DESCRIPTION_MIN_SHARED = 6;
/** At most this many matches are named in a refusal, best first. */
export const MAX_MATCHES = 3;

const STOPWORDS = new Set(
  (
    "a about above after again all also an and any are as at be been before being between both but by can could did do does doing during each either else even every few for from further had has have having how i if in into is it its just like may me more most much must my no nor not of off on once only or other our out over own per same shall should so some such than that the their them then there these they this those through to too under until up upon us very via was we were what when where which while who why will with within without would you your " +
    "use used uses using skill skills agent agents user users new one get got make makes making need needs needed want wants across around already always never whenever whether instead rather own"
  ).split(" "),
);

/** The part of a description that says what the skill is for: its `Not for ...` clauses name other subjects and are dropped. */
const withoutExclusions = (text) => text.replace(/\bnot\s+(?:for|before|when|during|to)\b[^.]*/gi, " ");

/** A light stem: plural and `-ing`, `-ed` endings, a doubled consonant they leave, and a final `e`, so `running`, `runs` and `run` agree. */
export function stem(word) {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 3 && /([^aeiou])\1$/.test(w) && !/(ll|ss|ff)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** The set of significant words of a text. */
export function significantWords(text) {
  const out = new Set();
  for (const raw of withoutExclusions(String(text ?? "")).toLowerCase().split(/[^a-z]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    const word = stem(raw);
    if (word.length >= 2 && !STOPWORDS.has(word)) out.add(word);
  }
  return out;
}

const sharedOf = (a, b) => {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  return [...small].filter((w) => large.has(w));
};

/** What a skill is compared by: the words of its name and of its description. */
export const profileOf = ({ name, description }) => ({ name, description: String(description ?? "").trim(), nameWords: significantWords(name), descriptionWords: significantWords(description) });

/**
 * How much `a` and `b` say the same, or null when they do not.
 * @returns {{ score: number, nameShared: string[], descriptionShared: string[] } | null}
 */
export function compare(a, b) {
  const nameShared = sharedOf(a.nameWords, b.nameWords);
  const nameSmall = Math.min(a.nameWords.size, b.nameWords.size);
  const nameRatio = nameSmall ? nameShared.length / nameSmall : 0;
  const nameHit = nameShared.length >= NAME_MIN_SHARED && nameRatio > 0.5;
  const descriptionShared = sharedOf(a.descriptionWords, b.descriptionWords);
  const descriptionSmall = Math.min(a.descriptionWords.size, b.descriptionWords.size);
  const descriptionRatio = descriptionSmall ? descriptionShared.length / descriptionSmall : 0;
  const descriptionHit = descriptionShared.length >= DESCRIPTION_MIN_SHARED && descriptionRatio > 0.5;
  if (!nameHit && !descriptionHit) return null;
  return { score: nameRatio + descriptionRatio, nameShared, descriptionShared };
}

/**
 * The skills of `others` that say what `candidate` says, best first, at most MAX_MATCHES.
 * @param {{name: string, description?: string}} candidate
 * @param {Array<{name: string, description?: string, origin?: string}>} others  never the candidate's own name
 * @returns {Array<{name: string, description: string, origin?: string, score: number, shared: string[]}>}
 */
export function findSimilar(candidate, others) {
  const wanted = profileOf(candidate);
  const found = [];
  for (const other of others) {
    if (other.name === candidate.name) continue;
    const hit = compare(wanted, profileOf(other));
    if (hit) found.push({ name: other.name, description: String(other.description ?? "").trim(), ...(other.origin ? { origin: other.origin } : {}), score: hit.score, shared: [...new Set([...hit.nameShared, ...hit.descriptionShared])].sort() });
  }
  return found.sort((x, y) => y.score - x.score || x.name.localeCompare(y.name)).slice(0, MAX_MATCHES);
}
