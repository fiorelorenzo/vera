// A card filed beside another and its labels, for what a run finds (`findings.mjs`) and for the cards a person approved (`head-api.mjs`).
import { labelIs } from "./project-of.mjs";

export const CARD_KINDS = ["bug", "feature", "improvement", "debt"];
/** The words teams use for each kind of card in their group for kinds, the likeliest first. */
const KIND_WORDS = { bug: ["bug", "fix"], feature: ["feature", "enhancement"], improvement: ["improvement", "refactor", "chore"], debt: ["refactor", "chore"] };
export const TYPE_WORDS = new Set(Object.values(KIND_WORDS).flat());

const groupOf = (label) => label.group?.toLowerCase();
export const isArea = (label) => groupOf(label) === "area" || label.name.toLowerCase().startsWith("area:");

/**
 * The kind's and the areas' labels. The kind comes from the workspace's group for kinds (`type`, or the one the source card's own kind is in),
 * where a second label of that group would be refused; only a team without one gets a loose label. The area is the one named when the team has
 * it, else the source card's.
 */
function kindAndAreas({ kind, area }, { labels, teamLabels }) {
  const named = (name, among = teamLabels) => among.find((l) => l.name.toLowerCase() === name.toLowerCase());
  const own = labels.find((l) => l.group && TYPE_WORDS.has(l.name.toLowerCase()));
  const group = teamLabels.some((l) => groupOf(l) === "type") ? "type" : own && groupOf(own);
  // Without a group, GitHub's own word stands for the two kinds that are neither a bug nor a debt.
  const words = group ? KIND_WORDS[kind] : [kind, ...(kind === "feature" || kind === "improvement" ? ["enhancement"] : [])];
  const kinds = group ? teamLabels.filter((l) => groupOf(l) === group) : teamLabels;
  const asked = area && (named(`area:${area}`) ?? named(area, teamLabels.filter((l) => !l.group || (groupOf(l) !== group && groupOf(l) !== "repo"))));
  return [words.map((word) => named(word, kinds)).find(Boolean), ...(asked ? [asked] : labels.filter(isArea))];
}

/**
 * From the source card the repository's label (of the `repo` group) and the one that makes it the project's, then a label for the kind and the
 * area, from the labels the team already has.
 *
 * @param {{ labels: object[], teamLabels: object[] }} source - what the tracker's `readSource` answered.
 * @param {{ label?: string }} [project]
 * @param {{ kind?: string, area?: string }} card - one of `CARD_KINDS`; a plan's card that names none is new work.
 */
export function cardLabels(source, project, { kind = "feature", area }) {
  const kept = source.labels.filter((label) => groupOf(label) === "repo" || Boolean(project?.label && labelIs(label, project.label)));
  // A tracker takes one label of a group: a group a kept label is in gets no second one.
  const taken = new Set(kept.map(groupOf).filter(Boolean));
  const added = kindAndAreas({ kind, area }, source).filter((label) => label && !taken.has(groupOf(label)));
  return [...new Map([...kept, ...added].map((label) => [label.id, label])).values()];
}

/**
 * Creates an approved card beside `beside`, in its team, project and milestone. Asked again under the same `id`, the tracker
 * answers the card it made.
 *
 * @param {{ readSource(card: string): Promise<object>, createIssue(input: object): Promise<{ identifier: string }> }} to
 * @param {{ label?: string } | undefined} project
 * @param {{ title: string, description?: string, estimate?: number, kind?: string, area?: string }} card
 */
export async function fileBeside(to, project, beside, id, card) {
  const source = await to.readSource(beside);
  return to.createIssue({
    id,
    teamId: source.teamId,
    title: card.title,
    description: card.description,
    priority: 3,
    labelIds: cardLabels(source, project, card).map((label) => label.id),
    ...(source.projectId ? { projectId: source.projectId } : {}),
    ...(source.milestoneId ? { projectMilestoneId: source.milestoneId } : {}),
    ...(source.estimates && card.estimate !== undefined ? { estimate: card.estimate } : {}),
  });
}
