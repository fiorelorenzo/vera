// Filing on Linear through the person's own connector (`mcp.linear.app`, its current tools). A card takes no id of ours there
// (that is the GraphQL API's, which a connector's sign-in does not reach), so it is found again by the marker in its text before
// it is made. A project can be made, with milestones; a dependency is a blocking relation; estimates only where the team uses them.
import { CARD_KINDS, cardLabels, isArea } from "../../code/card-labels.mjs";
import { byName, footer, listOf, markedIds, markerOf, short, FilingStop } from "./common.mjs";

/** Linear's free plan holds this many issues that are not archived. */
export const FREE_ISSUES = 250;
const PAGE = 50;
const MAX_PAGES = 20;
/** How far Linear's clock may be from this one. */
const CLOCK_MS = 600_000;

const entitiesOf = (data) => (listOf(data?.entities).length ? listOf(data.entities) : listOf(data?.results).length ? listOf(data.results) : listOf(data).length ? listOf(data) : data ? [data] : []).map((each) => each?.entity ?? each);
const madeOf = (data, kind) => data?.[kind] ?? data?.entity ?? data;
const nameOf = (value) => (typeof value === "string" ? value : (value?.name ?? ""));

/** Whether a relation says the other issue blocks this one. */
const blocksThis = (relation) => {
  const type = String(relation.relationType ?? "").toLowerCase();
  if (!type.includes("block")) return false;
  return /blocked_?by/.test(type) || !String(relation.direction ?? "").toLowerCase().startsWith("out");
};

const ISSUE_SELECT = { identifier: true, title: true, url: true, description: true, createdAt: true, updatedAt: true, statusType: true, estimate: true, assignee: true, delegate: true, project: true, labels: true, projectMilestone: true, relations: true, comments: { select: { body: true }, limit: 10 } };

/** The identifier in an issue's address, which stays when its title, and so the rest of it, changes. */
const identifierIn = (url) => /\/issue\/([^/?#]+)/.exec(String(url ?? ""))?.[1]?.toUpperCase() ?? null;

/** An issue as the engine reads it. `deps`: the ids of the issues that block it. */
const entryOf = (issue) => ({
  ref: issue.id,
  key: issue.identifier ?? issue.id,
  url: issue.url ?? null,
  title: issue.title ?? "",
  body: issue.description ?? "",
  createdAt: issue.createdAt ?? null,
  updatedAt: issue.updatedAt ?? null,
  state: issue.statusType ?? null,
  open: !["completed", "canceled", "duplicate"].includes(issue.statusType),
  untouched: ["triage", "backlog", "unstarted", undefined, null].includes(issue.statusType),
  assignee: issue.assignee?.id ?? (nameOf(issue.assignee) || null),
  delegate: issue.delegate?.id ?? (nameOf(issue.delegate) || null),
  container: issue.project?.id ?? null,
  related: listOf(issue.relations).map((relation) => relation.issue?.id).filter(Boolean),
  estimate: issue.estimate == null || issue.estimate === "" ? null : Number(issue.estimate),
  labels: listOf(issue.labels).map(nameOf),
  milestone: issue.projectMilestone?.id ?? null,
  deps: listOf(issue.relations).filter(blocksThis).map((relation) => relation.issue?.id).filter(Boolean),
  comments: listOf(issue.comments).map((comment) => comment.body ?? ""),
});

export function createLinear(context) {
  const { call, link, tree, planId } = context;
  /** What `inspect` found, which the rest works with. */
  let found = null;

  async function retrieve(type, id, select) {
    const data = await call("RetrieveEntities", { entities: [{ type, id }], ...(select ? { selectByType: { [type]: { select } } } : {}) });
    const [entity] = entitiesOf(data);
    return entity?.id || entity?.identifier ? entity : null;
  }

  async function issues(view, args = {}) {
    const items = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await call("ListIssues", { view, limit: PAGE, skip: page * PAGE, ...args });
      const some = listOf(data.issues ?? data.items ?? data);
      items.push(...some);
      if (!(data.page?.hasMore ?? some.length === PAGE)) break;
    }
    return items;
  }

  async function teamLabels(teamId) {
    const items = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await call("ListIssueLabels", { view: { type: "Team", team: { id: teamId } }, limit: PAGE, skip: page * PAGE, select: { name: true, group: true } });
      const some = listOf(data.issueLabels ?? data.labels ?? data.items ?? data);
      items.push(...some);
      if (!(data.page?.hasMore ?? some.length === PAGE)) break;
    }
    return items.map((label) => ({ id: label.id, name: label.name, group: label.group?.name ?? label.parent?.name ?? null }));
  }

  /** The labels a card gets: its kind's and area's, from the team's own, beside those of the card it sits beside. */
  const labelsOf = (card) => cardLabels({ labels: found.besideLabels, teamLabels: found.teamLabels }, undefined, { kind: CARD_KINDS.includes(card.kind) ? card.kind : "feature", area: card.area });

  /** Issues of the free plan, where the workspace is on it: null where it has no limit. */
  async function room(need) {
    const me = await call("GetCurrentUser", { select: { organization: { select: { subscription: true } } } });
    const plan = String((me.organization ?? me.user?.organization ?? me.viewer?.organization)?.subscription?.plan ?? "").toLowerCase();
    if (plan !== "free") return null;
    const used = (await issues({ type: "All" }, { archiveMode: "active", select: { identifier: true } })).length;
    return { max: FREE_ISSUES, used, need };
  }

  return {
    kind: "linear",

    /**
     * `beside` is a card of the linked project whose team, labels and milestone the new ones take: what is taken is answered
     * as `like`, for the person to read. With `approved`, the target of their yes, that is what is used, not what is there now.
     */
    async inspect({ cards, beside, newProject, need, approved }) {
      const cannot = [];
      const project = await retrieve("Project", link.id, { name: true, url: true, teams: true, milestones: { select: { name: true, description: true } } });
      if (!project) throw new FilingStop("access", "Your Linear does not show the linked project.");
      let besideIssue = null;
      if (beside && !approved) {
        besideIssue = await retrieve("Issue", beside, { identifier: true, team: true, project: true, labels: true, projectMilestone: true });
        if (!besideIssue) throw new FilingStop("beside", `There is no card ${short(beside, 40)} on Linear that you can read.`);
        if (besideIssue.project?.id !== link.id) throw new FilingStop("beside", `${short(beside, 40)} is not a card of the linked Linear project: leave beside out, or name one of that project.`);
      }
      const teams = listOf(project.teams);
      const teamId = approved?.team?.id ?? besideIssue?.team?.id ?? teams[0]?.id;
      if (!teamId || !teams.some((each) => each.id === teamId)) {
        throw new FilingStop(approved ? "moved" : "access", approved ? "The linked project is no longer in the team you said yes to." : "The linked Linear project has no team you can see.");
      }
      const [team, labels] = await Promise.all([retrieve("Team", teamId, { name: true, estimateScale: true }), teamLabels(teamId)]);
      const estimates = team?.estimateScale?.type !== "notUsed";
      if (!estimates && cards.some((card) => card.estimate != null)) cannot.push("estimates");
      const names = new Set(approved ? (approved.like?.labels ?? []) : listOf(besideIssue?.labels).map(nameOf));
      const besideLabels = labels.filter((label) => names.has(label.name));
      /* A new project has none of the other's milestones. */
      const under = approved ? approved.like?.milestone : newProject ? null : besideIssue?.projectMilestone;
      found = { teamId, estimates, teamLabels: labels, besideLabels, besideMilestone: under?.id ?? null, project, newProject };
      const like = approved
        ? approved.like
        : besideIssue && {
            key: besideIssue.identifier ?? beside,
            /* Only what a new card gets from it: its repository's and area's labels (`card-labels.mjs`). */
            labels: besideLabels.filter((label) => label.group?.toLowerCase() === "repo" || isArea(label)).map((label) => label.name),
            ...(under?.id ? { milestone: { id: under.id, name: short(under.name, 200) } } : {}),
          };
      const areas = labels.filter(isArea);
      const without = areas.length ? cards.filter((card) => card.overlaps?.choice !== "update" && !labelsOf(card).some(isArea)) : [];
      if (without.length) throw new FilingStop("area", `Name in each card's \`area\` one of the team's area labels: ${areas.map((label) => label.name).join(", ")}.`);
      const full = need > 0 ? await room(need) : null;
      return {
        cannot,
        estimates,
        destination: newProject ? { name: tree.project.title } : { name: project.name ?? link.name, url: project.url ?? link.url },
        team: { id: teamId, name: short(team?.name, 200) || teamId },
        ...(like ? { like } : {}),
        ...(full && full.used + full.need > full.max ? { full } : {}),
      };
    },

    capabilities: () => ({ estimates: found.estimates, dependencies: true, relations: true, milestones: true }),
    labelNames: (card) => labelsOf(card).map((label) => label.name),

    /** The project the cards go in: the linked one, or a new one found by its marker or made. */
    async container() {
      if (!found.newProject) return { ref: link.id, url: found.project.url ?? link.url ?? null, made: false };
      const marker = markerOf(planId);
      const recent = await call("ListProjects", { view: { type: "Team", teamId: found.teamId }, orderBy: "createdAt", orderDirection: "DESC", limit: PAGE, select: { name: true, description: true, url: true } });
      const known = listOf(recent.projects ?? recent.items ?? recent).find((project) => String(project.description ?? "").includes(marker));
      if (known) return { ref: known.id, url: known.url ?? null, made: true };
      const made = madeOf(await call("CreateProject", { name: tree.project.title, teams: [{ id: found.teamId }], description: `${context.planUrl}#${marker}`.slice(0, 255) }), "project");
      if (!made?.id) throw new Error("Linear made no project");
      return { ref: made.id, url: made.url ?? null, made: true };
    },

    async milestone(milestone, container) {
      const project = await retrieve("Project", container.ref, { milestones: { select: { name: true, description: true } } });
      const known = listOf(project?.milestones);
      const mine = known.find((each) => markedIds(planId, each.description).includes(milestone.id));
      if (mine) return { ref: mine.id, made: true };
      const theirs = byName(known, milestone.title);
      if (theirs) return { ref: theirs.id, made: false };
      const made = madeOf(await call("CreateProjectMilestone", { name: milestone.title, project: { id: container.ref }, description: footer(context, milestone.id) }), "projectMilestone");
      if (!made?.id) throw new Error("Linear made no milestone");
      return { ref: made.id, made: true };
    },

    /** The issues made since filing began, wherever they are by now: a card of this plan may have been moved. */
    async list(_container, since) {
      const items = await issues({ type: "All" }, {
        filter: { createdAt: { $after: new Date(since - CLOCK_MS).toISOString() } },
        orderBy: "createdAt",
        orderDirection: "ASC",
        select: ISSUE_SELECT,
      });
      return items.map(entryOf);
    },

    async create(card, { container, milestone, body }) {
      const labels = labelsOf(card);
      const data = await call("CreateIssue", {
        title: card.title,
        description: body,
        team: { id: found.teamId },
        project: { id: container.ref },
        ...(milestone ? { milestone: { id: milestone } } : found.besideMilestone ? { milestone: { id: found.besideMilestone } } : {}),
        ...(found.estimates && card.estimate != null ? { estimate: { points: card.estimate } } : {}),
        /* The backlog, whatever state the team starts cards in: a card to do is one Vera Code may take by itself. */
        state: { type: "backlog" },
        ...(labels.length ? { labels: labels.map(({ id }) => ({ id })) } : {}),
      });
      const made = madeOf(data, "issue");
      if (!made?.id && !made?.identifier) throw new Error("Linear made no card");
      return { ref: made.id ?? made.identifier, key: made.identifier ?? made.id, url: made.url ?? null };
    },

    async depend(made, on) {
      await call("UpdateIssue", { issue: { id: made.ref }, issueRelations: on.map((other) => ({ isBlockedBy: other.ref })) });
    },

    async relate(made, other) {
      await call("UpdateIssue", { issue: { id: made.ref }, issueRelations: [{ isRelatedTo: other.ref }] });
    },

    /** An existing card the plan writes on: Linear's own id for it, at the address the person saw. */
    async other(overlap) {
      const issue = await retrieve("Issue", overlap.cardId, ISSUE_SELECT);
      return issue && identifierIn(issue.url) === identifierIn(overlap.url) ? entryOf(issue) : null;
    },

    /** The fields of the plan an existing card lacks, and the estimate the plan gives; never its title or text. */
    async update(other, card, { milestone }) {
      const labels = labelsOf(card).filter((label) => !other.labels.includes(label.name));
      const change = {
        ...(found.estimates && card.estimate != null && other.estimate !== card.estimate ? { estimate: { points: card.estimate } } : {}),
        ...(milestone && !other.milestone ? { milestone: { id: milestone } } : {}),
        ...(labels.length ? { labels: [{ type: "add", ids: labels.map(({ id }) => id) }] } : {}),
      };
      if (Object.keys(change).length) await call("UpdateIssue", { issue: { id: other.ref }, ...change });
      return Object.keys(change);
    },

    async comment(other, text) {
      await call("PostComment", { body: text, target: { type: "Issue", id: other.ref } });
    },

    asMade: (entry) => entry.state === "backlog",

    async close(entry) {
      await call("UpdateIssue", { issue: { id: entry.ref }, state: { type: "canceled" } });
    },

    /** Whether a project or milestone holds nothing but what this plan made: every issue of it is asked for, archived too. */
    async empty(kind, made, { names, milestones = [] }) {
      const view = kind === "project" ? { type: "Project", projectId: made.ref } : { type: "ProjectMilestone", projectMilestoneId: made.ref };
      const items = await issues(view, { archiveMode: "all", select: { identifier: true } });
      if (items.length >= MAX_PAGES * PAGE || items.some((issue) => !names.has(issue.id) && !names.has(issue.identifier))) return false;
      if (kind !== "project") return true;
      const project = await retrieve("Project", made.ref, { milestones: { select: { name: true } } });
      return listOf(project?.milestones).every((milestone) => milestones.includes(milestone.id));
    },

    async closeMilestone(milestone) {
      await call("DeleteProjectMilestone", { projectMilestone: { id: milestone.ref } });
    },

    async closeContainer(container) {
      await call("DeleteProject", { project: { id: container.ref } });
    },
  };
}
