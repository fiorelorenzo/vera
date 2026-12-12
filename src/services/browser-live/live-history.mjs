// LOR-601, LOR-602: what the live browser panel shows of a tab, reduced from what Chrome reports.
//
// Pure functions, no I/O. Two rules run through all of them. The address the panel shows is the origin and the path,
// never the query, the fragment or credentials (an OAuth redirect or a magic link carries its secret there, and the
// frame store's record has never kept more than the site either, `frames.mjs`). And a title is one short printable
// line: a page chooses its title, so it is cut, stripped of control characters and never trusted to be small.

const TITLE_MAX = 120;
const URL_MAX = 200;
/** How many steps of a tab's navigation history the panel is sent: a window that always holds the current one. */
export const HISTORY_MAX = 30;
/** The title of a tab or a step that is withheld or denied. The head draws its own words for it. */
export const HIDDEN_TITLE = "Hidden page";

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** One printable line of at most `max` characters. */
export const cleanLine = (value, max = TITLE_MAX) =>
  typeof value === "string" ? value.replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

/** A path segment that looks like a capability token or an opaque id (a reset link, a verification code, a document id): 20 or more
 * characters of base64 or hex that are not a plain lower-case slug (a slug has no digit and no capital). */
export const looksLikeToken = (segment) => /^[A-Za-z0-9_+=-]{20,}$/.test(segment) && (/[0-9]/.test(segment) || (/[a-z]/.test(segment) && /[A-Z]/.test(segment)));

const dropTokens = (path) => path.split("/").map((seg) => (looksLikeToken(seg) ? "…" : seg)).join("/");

/** `https://host/path`, with no query, fragment or credentials, and no path segment that looks like a token. A scheme that is not a page (`data:`, `javascript:`,
 * `blob:`, `file:`) is reduced to the scheme alone. A value that does not parse is `""`. */
export function publicUrl(value) {
  if (typeof value !== "string" || value === "") return "";
  let u;
  try {
    u = new URL(value);
  } catch {
    return "";
  }
  if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}${dropTokens(u.pathname)}`.slice(0, URL_MAX);
  if (u.protocol === "chrome:" || u.protocol === "about:" || u.protocol === "edge:") return `${u.protocol}${u.host ? `//${u.host}` : ""}${dropTokens(u.pathname)}`.slice(0, URL_MAX);
  return u.protocol;
}

/** The name a person would call the tab by: its title, or, when Chrome made the title up from the address (an untitled
 * page is named by its address, which carries the path and sometimes the query), the site alone. */
export function tabTitle(title, url) {
  const line = cleanLine(title);
  const site = publicUrl(url);
  if (line === "") return site.replace(/^https?:\/\//, "");
  const lower = line.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(lower) || /^[^\s/?#]+\.[^\s/?#]+[/?#]/.test(lower)) return site.replace(/^https?:\/\//, "") || line.slice(0, 40);
  return line;
}

/** A tab with nothing in it: no address, `about:blank` or Chrome's new-tab page. The panel says "empty tab" for it, not "private page". */
export function isBlankUrl(value) {
  return typeof value !== "string" || /^(about:blank|chrome:\/\/newtab)\/?$/i.test(value.trim()) || value.trim() === "";
}

/**
 * `Page.getNavigationHistory`'s answer as the panel's list of steps: `{ current, entries }`, `current` an index into
 * `entries`, the entries after it the ones "forward" of the page. At most `HISTORY_MAX` entries, a window that holds the
 * current one (the steps nearest to it on each side). `null` when the answer is not that shape.
 */
export function mapHistory(answer, max = HISTORY_MAX, hidden = () => false) {
  const list = answer?.entries;
  const at = answer?.currentIndex;
  if (!Array.isArray(list) || list.length === 0 || !Number.isInteger(at) || at < 0 || at >= list.length) return null;
  let from = 0;
  if (list.length > max) from = Math.min(Math.max(0, at - Math.floor(max / 2)), list.length - max);
  // A step on a page that is never shown (`hidden`) keeps its place in the list and nothing else: the site, a fixed title.
  // A step on a blank page (`about:blank`, the new-tab page) is a blank step, the same rule as a blank tab: nothing to hide, nothing to say.
  const entries = list.slice(from, from + max).map((entry) => {
    if (isBlankUrl(entry?.url)) return { title: "", url: "" };
    return hidden({ url: entry?.url, title: entry?.title })
      ? { title: HIDDEN_TITLE, url: hostOnly(entry?.url) }
      : { title: tabTitle(entry?.title, entry?.url), url: publicUrl(entry?.url) };
  });
  return { current: at - from, entries };
}

// Words that only join "Chrome" to a name ("Chrome di Alice", "Chrome for work", "Chrome per il lavoro", "The Studio Chrome"): with "Chrome" gone they
// say nothing, so they are dropped from either end of what is left. Italian and English, the two languages a mount's title is written in. Only
// in lower case, except as the title's first word: a capital inside a title is a name's ("Chrome Da Vinci" stays "Da Vinci").
const LINK_WORDS = new Set([
  "di", "del", "dello", "della", "dei", "degli", "delle", "da", "dal", "dallo", "dalla", "dai", "dagli", "dalle", "per",
  "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "of", "for", "from", "the", "a", "an",
]);
// Words that are not a name on their own ("My Chrome", "Il mio Chrome"): when nothing else is left the title is kept whole.
const OWNER_WORDS = new Set([
  "my", "our", "your", "his", "her", "their", "its", "mio", "mia", "miei", "mie", "tuo", "tua", "tuoi", "tue", "suo", "sua", "suoi", "sue",
  "nostro", "nostra", "nostri", "nostre", "vostro", "vostra", "vostri", "vostre", "loro",
]);
// An elided preposition in front of the name, in lower case: "Chrome dell'ufficio" -> "ufficio", while a name ("Chrome D'Angelo") stays.
const ELIDED_LINK = /^(?:dell|dall|nell|sull|all|d)['’](?=\S)/;
// The possessive on the word in front of "Chrome": "Alice's Chrome" -> "Alice", "James' Chrome" -> "James".
const POSSESSIVE = /(?<=\S)['’]s?$/i;
const isChrome = (word) => word.toLowerCase() === "chrome";

/**
 * The short name of a profile for a chip, from the mount's title in one language. The word "Chrome" is what every mount's title shares and says
 * nothing the chip does not, so it goes, and with it the words that only joined it to the name: "Chrome personale" -> "Personale", "Studio Chrome"
 * -> "Studio", "Chrome di Alice" and "Alice's Chrome" -> "Alice", "Chrome per il lavoro" -> "Lavoro". A title that would leave no name ("My
 * Chrome", "Il mio Chrome") is kept whole; one that leaves nothing at all ("Chrome") gives way to `fallback`, the mount's own name.
 */
export function profileLabel(title, fallback) {
  const line = cleanLine(typeof title === "string" ? title : "", 40);
  const words = line.split(" ").filter((w) => w !== "");
  let text = line;
  if (words.some(isChrome)) {
    const rest = words.flatMap((word, i) =>
      isChrome(word) ? [] : [{ word: isChrome(words[i + 1] ?? "") ? word.replace(POSSESSIVE, "") : word, first: i === 0 }],
    );
    const isLink = ({ word, first }) => LINK_WORDS.has(first ? word.toLowerCase() : word);
    while (rest.length > 0 && isLink(rest[0])) rest.shift();
    while (rest.length > 0 && isLink(rest[rest.length - 1])) rest.pop();
    if (rest.length > 0) rest[0].word = rest[0].word.replace(ELIDED_LINK, "");
    const name = rest.map((r) => r.word).filter((w) => w !== "");
    text = name.length === 0 ? "" : name.every((w) => OWNER_WORDS.has(w.toLowerCase())) ? line : name.join(" ");
  }
  text ||= cleanLine(fallback, 40);
  return text === "" ? "" : text[0].toUpperCase() + text.slice(1);
}

/** Only the site of an address: `https://host/` for a web page, the scheme (and host) for anything else. What a tab that is
 * withheld or denied is shown by. */
export function hostOnly(value) {
  let u;
  try {
    u = new URL(String(value ?? ""));
  } catch {
    return "";
  }
  if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}/`.slice(0, URL_MAX);
  return `${u.protocol}${u.host ? `//${u.host}` : ""}`.slice(0, URL_MAX);
}
