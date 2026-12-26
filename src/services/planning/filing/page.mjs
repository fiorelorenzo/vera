// A plan as a page of its project (docs/develop/servers/planning.md, "Filing"): where the project links no tracker, the plan itself; where
// its cards went to one, the record of what was decided and why, with each card's address. Written once, found again by the
// plan's marker, never over what a person wrote there.
import { ordered } from "../tree.mjs";
import { markerOf, short } from "./common.mjs";

const slug = (title) =>
  title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");

export const pagePath = (planId, title) => `plans/${[slug(title), planId.slice(5, 13)].filter(Boolean).join("-")}.md`;

const indented = (text) => text.split("\n").map((line) => (line ? `  ${line}` : "")).join("\n");
const oneLine = (text) => short(text, 1000).replace(/([\\`*_[\]<>])/g, "\\$1");

/**
 * @param {object} plan
 * @param {object} words - the tracker's or the plan's language (`chat-strings.mjs`, `planning.filing`).
 * @param {Record<string, { key: string, url?: string }>} [made] - what each card became.
 */
export function planPage(plan, words, made = {}) {
  const tree = plan.proposal;
  const cards = ordered(tree).filter((card) => !card.dropped);
  const titleOf = new Map(tree.cards.map((card) => [card.id, card.title]));
  const line = (card) => {
    const filed = made[card.id];
    const extra = [
      ...(card.estimate != null ? [words.points(card.estimate)] : []),
      ...(card.after.length ? [words.after(card.after.map((id) => titleOf.get(id)).filter(Boolean).join(", "))] : []),
      ...(filed ? [filed.url ? `[${filed.key}](${filed.url})` : filed.key] : []),
    ];
    return [`- **${oneLine(card.title)}**${extra.length ? ` (${extra.join("; ")})` : ""}`, ...(card.body ? ["", indented(card.body)] : [])].join("\n");
  };
  const groups = [{ id: null }, ...tree.milestones]
    .map((milestone) => ({ milestone, cards: cards.filter((card) => (card.milestone ?? null) === milestone.id) }))
    .filter((group) => group.cards.length);
  const section = (title, lines) => (lines.length ? ["", `## ${title}`, "", ...lines] : []);
  return [
    `# ${oneLine(tree.title)}`,
    ...(plan.goal ? ["", plan.goal] : []),
    ...section(words.cards, groups.flatMap(({ milestone, cards: inside }) => [...(milestone.id ? [`### ${oneLine(milestone.title)}`, ""] : []), ...inside.map(line), ""])),
    ...section(words.leftOut, tree.leftOut.map((each) => `- ${oneLine(each)}`)),
    ...section(
      words.decided,
      plan.questions.filter((question) => question.answer !== undefined).map((question) => `- ${oneLine(question.text)} **${oneLine(question.answer)}**`),
    ),
    ...section(
      words.rests,
      plan.findings.map((finding) => `- ${oneLine(finding.claim)}${finding.verified ? "" : ` (${words.unverified})`}`),
    ),
    "",
    `<!-- vera:plan ${markerOf(plan.id, "_page")} -->`,
    "",
  ].join("\n");
}

/**
 * Writes the page as the plan's person. One already there with this plan's marker is the one written before a crash; anything
 * else at that address is left as it is, and the page takes the next one.
 */
export async function writePage({ transport, identity, project, plan, content }) {
  const marker = markerOf(plan.id, "_page");
  const first = pagePath(plan.id, plan.proposal.title);
  for (const path of [first, first.replace(/\.md$/, "-2.md")]) {
    const written = await transport.page.write({ identity, project, path, content, base: null });
    if (!written.conflict) return { path, version: written.version };
    const there = await transport.page.read({ identity, project, path });
    if (there?.text?.includes(marker)) return { path, version: there.version };
  }
  throw Object.assign(new Error("a page of another is at the plan's address"), { tool: true });
}
