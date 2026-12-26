// Filing on GitHub issues as the person (`settings/github-tracker.mjs`). An issue is found again by the marker in its text,
// kept in a comment GitHub does not draw. Milestones and blocking dependencies are GitHub's own; issues hold no estimate and
// there is no project to make; labels and milestones only for who may triage the repository.
import { CARD_KINDS, cardLabels, isArea, TYPE_WORDS } from "../../code/card-labels.mjs";
import { byName, footer, markedIds, markerOf, short, FilingStop } from "./common.mjs";

const DAY_MS = 86_400_000;
/** Calls a card costs at most: its creation, its board item, its dependencies and the read back. */
const CALLS_PER_CARD = 6;

const hidden = (marker) => `<!-- vera:plan ${marker} -->`;
const numberOf = (value) => Number(/(?:\/(?:issues|pull)\/|#)(\d+)/.exec(String(value ?? ""))?.[1]) || null;

export function createGitHub(context) {
  const { link, tree, planId } = context;
  const board = link.id.startsWith("PVT_");
  let found = null;
  /* A board holds the issues of several repositories: every call names the one the person said yes to. */
  let repository = null;
  const call = (tool, args) => context.call(tool, { ...args, plan: planId, ...(board && repository ? { repository } : {}) });

  const entryOf = (issue, extra = {}) => ({
    ref: issue.number,
    key: `#${issue.number}`,
    url: issue.url,
    id: issue.id,
    nodeId: issue.nodeId,
    title: issue.title,
    body: issue.body,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    state: issue.state,
    open: issue.state === "open",
    untouched: issue.state === "open",
    assignee: issue.assignees?.[0] ?? null,
    labels: issue.labels,
    milestone: issue.milestone,
    commentCount: issue.comments,
    ...extra,
  });

  /* Only kinds and areas: whatever label a repository takes a ready or a delegated issue by is never put on one. */
  const labelsOf = (card) =>
    found.canTriage
      ? cardLabels({ labels: found.besideLabels, teamLabels: found.labels }, undefined, { kind: CARD_KINDS.includes(card.kind) ? card.kind : "feature", area: card.area }).filter(
          (label) => isArea(label) || TYPE_WORDS.has(label.name.toLowerCase()),
        )
      : [];

  return {
    kind: "github",

    /**
     * `beside` is an issue of the repository whose area labels and milestone the new ones take, answered as `like` for the
     * person to read. With `approved`, the target of their yes, that is what is used, and that repository.
     */
    async inspect({ cards, beside, newProject, need, approved }) {
      repository = approved?.repository?.id ?? null;
      const info = await call("info", {});
      if (!info.hasIssues) throw new FilingStop("no_issues", `${info.fullName} has its issues turned off.`);
      if (!info.issuesWrite) throw new FilingStop("app_read_only", "The GitHub App may only read issues: an administrator gives it Issues: write.");
      if (approved && approved.repository?.id !== info.repositoryId) throw new FilingStop("moved", "The project no longer files to the repository you said yes to.");
      repository = info.repositoryId;
      let like = approved?.like ?? null;
      if (beside && !approved) {
        const elsewhere = /^https?:/.test(beside) && !beside.toLowerCase().startsWith(`${info.url}/`.toLowerCase());
        const number = elsewhere ? null : numberOf(beside);
        const issue = number
          ? await call("issue", { number }).catch((error) => {
              if (error.state) throw error;
              return null;
            })
          : null;
        if (!issue) throw new FilingStop("beside", `There is no issue ${short(beside, 40)} in ${info.fullName}.`);
        const milestone = info.milestones.find((each) => each.number === issue.issue.milestone);
        like = {
          key: `#${number}`,
          labels: issue.issue.labels.filter((name) => isArea({ name })),
          ...(milestone ? { milestone: { id: milestone.number, name: short(milestone.title, 200) } } : {}),
        };
      }
      const labels = info.labels.map((label) => ({ id: label.name, name: label.name, group: null }));
      found = { ...info, labels, besideLabels: (like?.labels ?? []).map((name) => ({ id: name, name, group: null })), besideMilestone: like?.milestone?.id ?? null };
      const cannot = [];
      if (newProject) cannot.push("no_new_project");
      if (cards.some((card) => card.estimate != null)) cannot.push("estimates");
      if (!info.canTriage) cannot.push("labels");
      if (!info.canTriage && tree.milestones.length) cannot.push("milestones");
      if (board && !info.board?.writable) cannot.push("board");
      const areas = labels.filter(isArea);
      const without = info.canTriage && areas.length ? cards.filter((card) => card.overlaps?.choice !== "update" && !labelsOf(card).some(isArea)) : [];
      if (without.length) throw new FilingStop("area", `Name in each card's \`area\` one of the repository's area labels: ${areas.map((label) => label.name).join(", ")}.`);
      return {
        cannot,
        estimates: false,
        destination: { name: info.fullName, url: `${info.url}/issues` },
        repository: { id: info.repositoryId, name: info.fullName },
        ...(like ? { like } : {}),
        ...(info.rate.remaining != null && info.rate.remaining < need * CALLS_PER_CARD ? { rate: { resetAt: info.rate.resetAt } } : {}),
      };
    },

    capabilities: () => ({ estimates: false, dependencies: true, relations: false, milestones: found.canTriage }),
    labelNames: (card) => labelsOf(card).map((label) => label.name),

    async container() {
      return null;
    },

    async milestone(milestone) {
      if (!found.canTriage) return { ref: null, made: false };
      const info = await call("info", {});
      const mine = info.milestones.find((each) => markedIds(planId, each.description).includes(milestone.id));
      if (mine) return { ref: mine.number, made: true };
      const theirs = byName(info.milestones.map((each) => ({ ...each, name: each.title })), milestone.title);
      if (theirs) return { ref: theirs.number, made: false };
      const { milestone: made } = await call("createMilestone", { title: milestone.title, description: `${footer(context, milestone.id)}\n${hidden(markerOf(planId, milestone.id))}` });
      return { ref: made.number, made: true };
    },

    async list(_container, since) {
      const { issues } = await call("issues", { since: new Date(since - DAY_MS).toISOString() });
      return issues.map((issue) => entryOf(issue));
    },

    /** Dependencies are not on the list: read issue by issue where the plan has them. */
    async details(entry) {
      const data = await call("issue", { number: entry.ref });
      return entryOf(data.issue, { deps: data.blockedBy, comments: data.comments.map((comment) => comment.body) });
    },

    async create(card, { milestone, body, marker }) {
      const labels = labelsOf(card);
      const { issue } = await call("createIssue", {
        title: card.title,
        body: `${body}\n${hidden(marker)}`,
        labels: labels.map((label) => label.name),
        milestone: milestone ?? (found.canTriage ? found.besideMilestone : null),
      });
      const made = { ref: issue.number, key: `#${issue.number}`, url: issue.url, id: issue.id, nodeId: issue.nodeId };
      await this.adopt(made);
      return made;
    },

    /** Also for one found after a crash: adding an item twice adds nothing. */
    async adopt(made) {
      if (board && found.board?.writable && made.nodeId) await call("addToBoard", { nodeId: made.nodeId });
    },

    async depend(made, on, entry) {
      const has = new Set(entry?.deps ?? (await call("issue", { number: made.ref })).blockedBy);
      for (const other of on) if (!has.has(other.id)) await call("block", { number: made.ref, blockedBy: other.id });
    },

    /** An existing issue the plan writes on: its number in this repository, at the address the person saw. */
    async other(overlap) {
      const number = Number(overlap.cardId);
      if (!number || String(overlap.url).toLowerCase() !== `${found.url}/issues/${number}`.toLowerCase()) return null;
      const data = await call("issue", { number }).catch((error) => {
        if (error.state) throw error;
        return null;
      });
      return data ? entryOf(data.issue, { deps: data.blockedBy, comments: data.comments.map((comment) => comment.body) }) : null;
    },

    async update(other, card, { milestone }) {
      const added = labelsOf(card).map((label) => label.name).filter((name) => !other.labels.includes(name));
      const change = {
        ...(added.length ? { labels: [...other.labels, ...added] } : {}),
        ...(milestone && !other.milestone ? { milestone } : {}),
      };
      if (Object.keys(change).length) await call("updateIssue", { number: other.ref, ...change });
      return Object.keys(change);
    },

    async comment(other, text) {
      await call("comment", { number: other.ref, body: text });
    },

    async close(entry) {
      await call("updateIssue", { number: entry.ref, state: "closed" });
    },

    /** Whether a milestone holds nothing but this plan's issues: GitHub counts every one and every pull request in it. */
    async empty(_kind, made, { count }) {
      return (await call("milestone", { number: made.ref })).issues <= count;
    },

    async closeMilestone(milestone) {
      await call("closeMilestone", { number: milestone.ref });
    },

    async closeContainer() {},

    asMade: (entry) => entry.untouched,
  };
}
