// Filing on Jira through the person's own Atlassian connector (MCP v2). An issue carries a label of its plan and, in its text,
// its card's marker, so it is found again before it is made. Jira has no milestones and no tool that makes a project: a
// milestone becomes an epic, a new project one epic that holds its cards. A dependency is a "Blocks" link, which Atlassian
// runs through `executeWrite`; where an administrator denies that, it is said on the card instead. Points only where the
// project's screen has a field for them.
import { textOfAdf } from "../../code/jira.mjs";
import { footer, listOf, markerOf, short, FilingStop } from "./common.mjs";

const PAGE = 100;
const MAX_PAGES = 20;
const KINDS = { bug: ["Bug", "Task"], feature: ["Story", "New Feature", "Task"], improvement: ["Improvement", "Task"], debt: ["Task", "Story"] };
const POINTS = ["story points", "story point estimate"];
const KEY = /^[A-Z][A-Z0-9_]{0,31}$/;
/** A status that says work was not done. */
const CANCELLED = /cancel|won.?t|declin|reject|annull/i;
/** The key in an issue's address. */
const keyIn = (url) => /\/browse\/([A-Z][A-Z0-9_]*-\d+)/.exec(String(url ?? ""))?.[1] ?? null;

const textOf = (value) => (typeof value === "string" ? value : value && typeof value === "object" ? textOfAdf(value) : "");
const unwrap = (data) => data?.data ?? data;
export const planLabel = (planId) => `vera-${planId}`;
const labelName = (name) => String(name).replace(/\s+/g, "-").slice(0, 255);

export function createJira(context) {
  const { call, link, tree, planId } = context;
  const cloudId = link.site;
  const tools = new Set(link.tools ?? []);
  const reads = tools.has("executeRead");
  const linksAllowed = tools.has("executeWrite");
  let found = null;

  const read = (name, inputs) => call("executeRead", { name, cloudId, inputs }).then(unwrap);
  const browse = (key) => (link.url ? `${link.url.replace(/\/browse\/[^/]*$/, "")}/browse/${key}` : null);

  async function search(jql, fields) {
    const items = [];
    let nextPageToken;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = unwrap(await call("searchJiraIssuesUsingJql", { cloudId, jql, fields, maxResults: PAGE, ...(nextPageToken ? { nextPageToken } : {}) }));
      items.push(...listOf(data.issues));
      nextPageToken = data.isLast === true ? null : (data.nextPageToken ?? data.issues?.nextPageToken);
      if (!nextPageToken) break;
    }
    return items;
  }

  const entryOf = (issue) => {
    const fields = issue.fields ?? {};
    const points = Object.entries({ ...fields.customFields, ...fields }).find(([name]) => POINTS.includes(name.toLowerCase()))?.[1];
    const links = listOf(fields.issuelinks);
    return {
      ref: issue.key,
      key: issue.key,
      url: browse(issue.key),
      title: fields.summary ?? "",
      body: textOf(fields.description),
      createdAt: fields.created ?? null,
      updatedAt: fields.updated ?? null,
      state: fields.status?.name ?? null,
      open: fields.status?.statusCategory?.key !== "done",
      untouched: (fields.status?.statusCategory?.key ?? "new") === "new",
      assignee: fields.assignee?.accountId ?? null,
      related: [...links.map((each) => each.inwardIssue?.key ?? each.outwardIssue?.key), ...listOf(fields.subtasks).map((each) => each.key)].filter(Boolean),
      estimate: typeof points === "number" ? points : null,
      labels: listOf(fields.labels),
      milestone: fields.parent?.key ?? null,
      deps: links.filter((each) => /blocks/i.test(each.type?.name ?? "") && each.inwardIssue).map((each) => each.inwardIssue.key),
      comments: listOf(fields.comment?.comments ?? fields.comment).map((comment) => textOf(comment.body)),
    };
  };

  const FIELDS = ["summary", "description", "status", "created", "updated", "assignee", "labels", "parent", "issuelinks", "subtasks", "comment"];

  const transitionsOf = async (key) => listOf((await read("listJiraIssueTransitions", { issueIdOrKey: key })).transitions);

  /** The names of the project's issue types, for the one each kind of card and each epic becomes. */
  async function types() {
    if (!reads) return null;
    const data = await read("listJiraProjectIssueTypesMetadata", { projectIdOrKey: link.id, maxResults: 200 });
    return listOf(data.issueTypes ?? data.values ?? data).filter((type) => !type.subtask);
  }

  /** The name of the points field, where the type that holds a feature has one. */
  async function pointsField(type) {
    if (!reads || !type?.id) return null;
    const data = await read("getJiraIssueTypeMetaWithFields", { projectIdOrKey: link.id, issueTypeId: String(type.id), requiredFieldsOnly: false, maxResults: 200 });
    const fields = listOf(data.fields ?? data.values ?? data);
    return fields.map((field) => field.name).find((name) => POINTS.includes(String(name).toLowerCase())) ?? null;
  }

  const typeFor = (names) => {
    if (!found.types) return names[0] === "Epic" ? "Epic" : names.at(-1);
    return names.map((name) => found.types.find((type) => type.name.toLowerCase() === name.toLowerCase())?.name).find(Boolean) ?? null;
  };

  const create = async ({ issueType, title, body, labels, parent, extra }) => {
    const data = unwrap(
      await call("createJiraIssue", {
        cloudId,
        projectKey: link.id,
        issueType,
        summary: title,
        description: body,
        labels: [planLabel(planId), ...labels],
        ...(parent ? { parent } : {}),
        ...(extra ? { additional_fields: extra } : {}),
      }),
    );
    const key = data.key ?? data.issue?.key;
    if (!key) throw new Error("Jira made no issue");
    return { ref: key, key, url: browse(key) };
  };

  /** To the Backlog status where the workflow has one and starts cards elsewhere: a card to do is one Vera Code may take. */
  async function toBacklog(made) {
    if (!reads) return made;
    const backlog = (await transitionsOf(made.ref)).find((each) => /^backlog$/i.test(each.to?.name ?? ""));
    if (backlog) {
      await call("transitionJiraIssue", { cloudId, issueIdOrKey: made.ref, transitionId: String(backlog.id) });
      found.backlog = true;
    }
    return made;
  }

  /** Whom the project gave a new issue to by itself. */
  async function assigneeOf(made) {
    const data = unwrap(await call("getJiraIssue", { cloudId, issueIdOrKey: made.ref, fields: ["assignee"] }));
    return { ...made, assignee: data.fields?.assignee?.accountId ?? null };
  }

  /** One found by its marker, as after a failed move, goes to the backlog if it still stands where the workflow started it. */
  async function toBacklogAgain(entry) {
    if (entry.untouched && !/^backlog$/i.test(entry.state ?? "")) await toBacklog(entry);
  }

  const labelsOf = (card) => {
    const area = card.area ? found.boardLabels.find((name) => [`area:${card.area}`, card.area].some((each) => name.toLowerCase() === each.toLowerCase())) : null;
    return [...new Set([...found.besideLabels, ...(area ? [labelName(area)] : [])])];
  };

  /** An epic of this plan's marker, or a new one. */
  async function epic(id, title) {
    const marker = new RegExp(`${markerOf(planId, id)}(?![a-z0-9-])`);
    const known = (await inPlan()).find((entry) => marker.test(entry.body));
    if (known) {
      await toBacklogAgain(known);
      return { ref: known.ref, url: known.url, made: true };
    }
    const made = await toBacklog(await create({ issueType: typeFor(["Epic"]), title, body: footer(context, id), labels: [] }));
    return { ...made, made: true };
  }

  /** The issues of this plan, which its label gathers. */
  async function inPlan() {
    /* In any project: one of them may have been moved. */
    return (await search(`labels = "${planLabel(planId)}" ORDER BY created ASC`, found.estimateField ? [...FIELDS, found.estimateField] : FIELDS)).map(entryOf);
  }

  return {
    kind: "jira",

    /**
     * `beside` is an issue of the linked project whose labels and epic the new ones take, answered as `like` for the person to
     * read. With `approved`, the target of their yes, that is what is used, not what is there now.
     */
    async inspect({ cards, beside, newProject, approved }) {
      if (!KEY.test(link.id) || !cloudId) throw new FilingStop("access", "That is not a Jira project link.");
      const ofProject = (key) => String(key ?? "").startsWith(`${link.id}-`);
      let like = approved?.like ?? null;
      if (beside && !approved) {
        const issue = unwrap(await call("getJiraIssue", { cloudId, issueIdOrKey: beside, fields: ["summary", "labels", "parent"] }).catch((error) => {
          if (error.tool) throw new FilingStop("beside", `There is no issue ${short(beside, 40)} on Jira that you can read.`);
          throw error;
        }));
        if (!ofProject(issue.key)) throw new FilingStop("beside", `${short(beside, 40)} is not an issue of the linked Jira project: leave beside out, or name one of that project.`);
        const epic = issue.fields?.parent?.fields?.issuetype?.hierarchyLevel === 1 && ofProject(issue.fields.parent.key) ? issue.fields.parent.key : null;
        like = { key: issue.key, labels: listOf(issue.fields?.labels).filter((label) => !label.startsWith("vera-")), ...(epic ? { epic } : {}) };
      }
      const besideLabels = like?.labels ?? [];
      const besideParent = like?.epic ?? null;
      const all = await types();
      const hasEpic = !all || all.some((type) => type.name.toLowerCase() === "epic");
      found = { types: all, besideLabels, besideParent, boardLabels: context.boardLabels ?? [], newProject };
      const story = all && KINDS.feature.map((name) => all.find((type) => type.name.toLowerCase() === name.toLowerCase())).find(Boolean);
      found.estimateField = cards.some((card) => card.estimate != null) ? await pointsField(story) : null;
      found.milestones = tree.milestones.length > 0 && hasEpic;
      const cannot = [];
      if (tree.milestones.length) cannot.push(hasEpic ? "milestones_epics" : "milestones");
      if (newProject) cannot.push(found.milestones || !hasEpic ? "no_new_project" : "project_epic");
      if (!found.estimateField && cards.some((card) => card.estimate != null)) cannot.push("estimates");
      if (!linksAllowed && cards.some((card) => card.after.length || card.overlaps?.choice === "link")) cannot.push("dependencies");
      if (!reads) cannot.push("backlog");
      return { cannot, estimates: Boolean(found.estimateField), destination: { name: link.name, url: link.url }, ...(like ? { like } : {}) };
    },

    capabilities: () => ({ estimates: Boolean(found.estimateField), dependencies: linksAllowed, relations: linksAllowed, milestones: found.milestones }),
    labelNames: labelsOf,

    async container() {
      if (!found.newProject || found.milestones) return found.besideParent ? { ref: found.besideParent, url: browse(found.besideParent), made: false } : null;
      if (!typeFor(["Epic"])) return null;
      return epic("_plan", tree.project.title);
    },

    async milestone(milestone) {
      if (!found.milestones) return { ref: null, made: false };
      return epic(milestone.id, milestone.title);
    },

    list: inPlan,

    async create(card, { container, milestone, body }) {
      const names = KINDS[card.kind] ?? KINDS.feature;
      const issueType = typeFor(names) ?? names.at(-1);
      const parent = milestone ?? container?.ref ?? found.besideParent;
      const made = await create({
        issueType,
        title: card.title,
        body,
        labels: labelsOf(card),
        parent,
        extra: found.estimateField && card.estimate != null ? { [found.estimateField]: card.estimate } : null,
      });
      return assigneeOf(await toBacklog(made));
    },

    adopt: toBacklogAgain,
    asMade: (entry) => (found.backlog ? /^backlog$/i.test(entry.state ?? "") : entry.untouched),

    async depend(made, on) {
      for (const other of on) await call("executeWrite", { name: "createJiraIssueLink", cloudId, inputs: { linkType: "Blocks", inwardIssue: other.ref, outwardIssue: made.ref } });
    },

    async relate(made, other) {
      await call("executeWrite", { name: "createJiraIssueLink", cloudId, inputs: { linkType: "Relates", inwardIssue: made.ref, outwardIssue: other.ref } });
    },

    async other(overlap) {
      const data = unwrap(await call("getJiraIssue", { cloudId, issueIdOrKey: overlap.cardId, fields: found.estimateField ? [...FIELDS, found.estimateField] : FIELDS }).catch((error) => {
        if (error.tool) return null;
        throw error;
      }));
      if (!data?.key || data.key !== keyIn(overlap.url)) return null;
      const entry = entryOf(data);
      const comments = unwrap(await call("listJiraIssueComments", { cloudId, issueIdOrKey: entry.ref, maxResults: PAGE }));
      return { ...entry, comments: listOf(comments.comments ?? comments).map((comment) => textOf(comment.body)) };
    },

    async update(other, card, { milestone }) {
      const labels = labelsOf(card).filter((label) => !other.labels.includes(label));
      const fields = {
        ...(labels.length ? { labels: [...other.labels, ...labels] } : {}),
        ...(milestone && !other.milestone ? { parent: { key: milestone } } : {}),
      };
      const points = found.estimateField && card.estimate != null && other.estimate !== card.estimate;
      const change = [...Object.keys(fields), ...(points ? ["estimate"] : [])];
      if (change.length) {
        await call("editJiraIssue", { cloudId, issueIdOrKey: other.ref, ...(Object.keys(fields).length ? { fields } : {}), ...(points ? { additional_fields: { [found.estimateField]: card.estimate } } : {}) });
      }
      return change;
    },

    async comment(other, text) {
      await call("addOrEditJiraIssueComment", { cloudId, issueIdOrKey: other.ref, commentBody: text });
    },

    /**
     * Moves the issue to a status that says it was not done, and answers false where the workflow has none: it is never marked
     * done for work nobody did.
     */
    async close(entry) {
      if (!reads) return false;
      const transition = (await transitionsOf(entry.ref)).find((each) => each.to?.statusCategory?.key === "done" && CANCELLED.test(`${each.name} ${each.to?.name}`));
      if (!transition) return false;
      await call("transitionJiraIssue", { cloudId, issueIdOrKey: entry.ref, transitionId: String(transition.id) });
      return true;
    },

    /** Whether an epic holds nothing but what this plan made. */
    async empty(_kind, made, { names }) {
      const children = await search(`parent = "${made.ref}" ORDER BY created ASC`, ["summary"]);
      return children.length < MAX_PAGES * PAGE && children.every((issue) => names.has(issue.key));
    },

    async closeMilestone(milestone) {
      return this.close({ ref: milestone.ref });
    },

    async closeContainer(container) {
      return this.close({ ref: container.ref });
    },
  };
}
