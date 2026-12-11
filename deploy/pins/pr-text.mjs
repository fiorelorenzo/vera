// What a bump pull request says: the branch, the title (`chore(<scope>): bump <tool> to <version>`) and the body, which follows `.github/PULL_REQUEST_TEMPLATE.md` and is checked by
// `.github/kit/bin/pr_lint.py` before it is sent (`bump.mjs`), so CI's own `kit` job can never refuse it.
import { fill } from "./sources.mjs";

export const BRANCH_PREFIX = "bump/";

const slug = (label) => label.replace(/[^0-9A-Za-z._-]+/g, "-");

/** The start of every branch of the tool. Ids never start another id followed by a hyphen (`manifest.mjs`), so it names the tool alone. */
export const branchPrefix = (tool) => `${BRANCH_PREFIX}${tool.id}-`;

export const branchName = (tool, label) => `${branchPrefix(tool)}${slug(label)}`;

export const isBranchOf = (tool, branch) => branch.startsWith(branchPrefix(tool));

export const prTitle = (tool, label) => `chore(${tool.scope}): bump ${tool.id} to ${label}`;

const short = (value) => (/^[0-9a-f]{40,}$/.test(value) || value.length > 48 ? `${value.slice(0, 12)}...` : value);

/**
 * `tool` is the manifest entry (with its id), `current` and `latest` are `{ values, label }` as `readPins` and the resolver give them, `changed` is what `rewritePins` returned, `leftovers`
 * the lines of the repository that still say the old version, `card` the card the last line names.
 */
export function prBody({ tool, current, latest, changed, leftovers, card }) {
  const from = current.values.version ?? `sha256:${current.values.digest.slice(0, 12)}`;
  const link = tool.changelog ? fill(tool.changelog, { from, version: latest.label }) : null;
  const rows = [];
  for (const [file, edits] of changed) {
    const seen = new Set();
    for (const e of edits) {
      const key = `${file}\0${e.name}\0${e.from}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(`| \`${file}\` | ${e.name} | \`${short(e.from)}\` | \`${short(e.to)}\` |`);
    }
  }
  const lines = [
    "## What this changes",
    "",
    `I bump ${tool.id} from ${from} to ${latest.label}${link ? ` (changes: ${link})` : ""}. It is pinned in ${changed.size} ${changed.size === 1 ? "file" : "files"}, and every pin moves together with the checksum or digest it records:`,
    "",
    "| File | Value | Was | Now |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `I opened this pull request with \`node deploy/pins/bump.mjs\` from \`deploy/pins/manifest.json\`, while preparing a release. Nothing in an installation changes until a release that contains this change is published and the installation is updated.`,
    "",
    "## How I verified it",
    "",
    "I ran nothing by hand: the checks of this pull request are the proof, and `ci` has to be green before it merges. What the script itself did to produce the new values:",
    "",
    ...latest.evidence.map((e) => `- ${e}`),
    "",
    "The title and this text were checked with `.github/kit/bin/pr_lint.py` before the pull request was opened.",
    "",
    "## Anything a reviewer should look at twice",
    "",
    tool.notes ?? "Nothing beyond the release notes linked above.",
  ];
  if (leftovers.length) {
    lines.push("", `Other places that still say ${from}, which this change did not touch (a statement of fact in prose, a test, a fixture):`, "", ...leftovers.map((l) => `- \`${l}\``));
  }
  lines.push("", "## Screenshots", "", "None: no screen changes.", "", `Linear: ${card}.`, "");
  return lines.join("\n");
}
