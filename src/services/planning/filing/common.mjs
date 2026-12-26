// What every way of filing a plan shares: the marker that says which card of which plan an issue is, how it is written into a
// card, and how what is read back is compared with what was sent. A tracker reformats markdown and takes no id of ours through a
// person's connector, so a card is found again by its marker, never made twice.

/** Which card of which plan: `plan-0123456789abcdef/c1`; `/plan` marks what holds the whole plan, `/m1` a milestone. */
export const markerOf = (planId, id = "plan") => `${planId}/${id}`;

/** The ids of this plan's markers in a text: a marker ends where the id does (`c1` is not `c10`). */
export function markedIds(planId, text) {
  return [...String(text ?? "").matchAll(new RegExp(`${planId}/([a-z][a-z0-9-]{0,23})(?![a-z0-9-])`, "g"))].map((match) => match[1]);
}

/** A link back to the plan that carries the marker, which every tracker keeps as it is. */
export const footer = (context, id) => `[${context.words.planLink(context.title)}](${context.planUrl}#${markerOf(context.planId, id)})`;

/** A name of a tracker or card as the plan shows it: one line, bounded. */
export const short = (value, max = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export const listOf = (value) => (Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : Array.isArray(value?.nodes) ? value.nodes : []);

/** A text as its words, with the marks a tracker adds or removes left out. */
const wordsOf = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z]+;/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

/** Whether what was sent is in what was read, however the tracker laid it out. */
export const holdsText = (read, sent) => wordsOf(read).includes(wordsOf(sent));

export const sameTitle = (a, b) => short(a, 500) === short(b, 500);

/** `items` whose `name` matches, whatever its case. */
export const byName = (items, name) => items.find((item) => short(item.name).toLowerCase() === short(name).toLowerCase());

/** Where a tracker writes a plan's cards: Linear's project, Jira's project key, the GitHub repository (also behind a board). */
export const containerOf = (target) => (target?.tracker === "github" ? target.repository?.name : target?.id);

/**
 * Whether a yes may write on the card a proposed one overlaps: only one the service read from the board of the very place the
 * plan goes to, which `overlap.mjs` marks with its tracker, container and the tracker's own id. Anything else is shown only.
 */
export const writable = (overlap, target) =>
  Boolean(overlap?.cardId && target && overlap.tracker === target.tracker && overlap.server === target.server) &&
  String(overlap.container).toLowerCase() === String(containerOf(target)).toLowerCase();

/** A stop the plan cannot pass by itself: `code` says what its person does about it. */
export class FilingStop extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = "FilingStop";
    this.code = code;
    Object.assign(this, extra);
  }
}
