// Which project a card is, where several work the cards of one team and each names a label (docs/servers/code.md, "Which project a card is").
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
/** `wanted` is a label's name, or `group/name` for one of a group. */
const is = ({ name, group }, wanted) => same(name, wanted) || Boolean(group && same(`${group}/${name}`, wanted));
const has = (labels, wanted) => labels.some((label) => is(label, wanted));

/** The labels a card filed beside another takes from it: the repository's (of the `repo` group) and the one that makes it the project's. */
export const keptLabels = (labels, project) => labels.filter((label) => label.group?.toLowerCase() === "repo" || Boolean(project?.label && is(label, project.label)));

/**
 * Among `candidates` (the projects of the card's team): `{ project }`, which is undefined when there is none, or `{ refused, labels }` when
 * they are told apart by labels and the card has none of them (`noLabel`, with all) or more than one (`twoLabels`, with those it has).
 *
 * @param {{ label?: string }[]} candidates
 * @param {{ name: string, group?: string | null }[]} [labels] - the card's.
 */
export function byLabel(candidates, labels = []) {
  if (!candidates.some((project) => project.label)) return { project: candidates[0] };
  const found = candidates.filter((project) => project.label && has(labels, project.label));
  if (found.length === 1) return { project: found[0] };
  return found.length ? { refused: "twoLabels", labels: found.map((project) => project.label) } : { refused: "noLabel", labels: candidates.map((project) => project.label) };
}
