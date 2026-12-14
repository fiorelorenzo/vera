// The card a repo task may carry. A repository whose CI lints the pull request (`.github/kit`, configured by `.github/workflow.json`) refuses one whose title
// has the wrong type or scope or whose body does not end with `Linear: <ID>.`; a run with no card behind it could not know either, so its pull request went red.
// Here: the shape of a card id, the repository's own PR rules as the worker's prompt states them, and the card line the run's `open_pull_request` makes sure is last.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A Linear identifier: the team key, a dash, the number (`LOR-1165`). */
export const CARD_SHAPE = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6}$/;

/** @returns {string | null} the card id trimmed, null when none was given; throws when what was given is not a card id. */
export function cardOf(value) {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  const card = typeof value === "string" ? value.trim() : "";
  if (!CARD_SHAPE.test(card)) throw new Error(`card must be a Linear issue identifier such as LOR-1165, got ${JSON.stringify(String(value).slice(0, 40))}`);
  return card;
}

/** The repository's `.github/workflow.json` (the kit's one configuration) as an object, or null when it has none or it does not parse. */
export function workflowOf(dir) {
  if (!dir) return null;
  const file = join(dir, ".github", "workflow.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Throws when the repository's tracker has another key than the card's: its lint would refuse the card line. */
export function assertCardFits(card, workflow, repo) {
  const prefix = workflow?.tracker?.prefix;
  if (card && prefix && !card.startsWith(`${prefix}-`)) throw new Error(`card ${card} does not belong to ${repo ?? "this repository"}: its tracker uses the key ${prefix}`);
}

const list = (items) => items.map((i) => `\`${i}\``).join(", ");

/** The last line the repository's lint expects. */
export const cardLine = (card) => `Linear: ${card}.`;

/**
 * The text of the worker's prompt for a run that has a card (`{{CARD}}`): the card, what it is for, and the repository's pull request rules when it states them. Empty with no card.
 * @param {{ card: string | null | undefined, workflow: object | null }} run
 */
export function cardSection({ card, workflow }) {
  if (!card) return "";
  const lines = [
    `\n\n   **The card for this pull request is ${card}.** It is only what the pull request names: do not comment on it, move it or look it up. The last line of the pull request body is exactly \`${cardLine(card)}\` (the \`open_pull_request\` tool adds it when you leave it out).`,
  ];
  const pr = workflow?.pr;
  const commits = workflow?.commits;
  if (pr || commits) {
    lines.push("   This repository lints the pull request, and CI fails when it does not pass:");
    if (commits?.types?.length) {
      const scope = commits.scopes?.length ? `${commits.scope_required ? "" : "optional "}scope from ${list(commits.scopes)}` : "";
      lines.push(`   - title: \`type(scope): subject\`, type from ${list(commits.types)}${scope ? `, ${scope}` : ""}, at most ${pr?.title_max ?? 72} characters, the subject starting lowercase, no trailing period, no em or en dash;`);
    }
    const sections = (pr?.sections ?? []).map((s) => `\`## ${s.title}\`${s.required ? "" : " (optional)"}`);
    if (sections.length) lines.push(`   - body: start from \`.github/PULL_REQUEST_TEMPLATE.md\` and keep these sections in this order: ${sections.join(", ")}; none required left empty, no template comment left in, no em or en dash;`);
    if (pr?.card_line !== false && workflow?.tracker?.prefix) lines.push(`   - the last line of the body is \`${cardLine(card)}\`.`);
  }
  return lines.join("\n");
}

/** `body` with the card line as its last line: untouched when it already ends with one, the line alone when there is no body. */
export function withCardLine(body, card) {
  const text = typeof body === "string" ? body.replace(/\s+$/, "") : "";
  const last = text.split("\n").pop() ?? "";
  if (/^Linear: \S.*$/.test(last)) return text;
  return text ? `${text}\n\n${cardLine(card)}` : cardLine(card);
}
