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
      updatedAt: fields.updated ?? null,
      open: fields.status?.statusCategory?.key !== "done",
      untouched: (fields.status?.statusCategory?.key ?? "new") === "new",
      estimate: typeof points === "number" ? points : null,
      labels: listOf(fields.labels),
      milestone: fields.parent?.key ?? null,
      deps: links.filter((each) => /blocks/i.test(each.type?.name ?? "") && each.inwardIssue).map((each) => each.inwardIssue.key),
      comments: listOf(fields.comment?.comments ?? fields.comment).map((comment) => textOf(comment.body)),
    };
  };

  const FIELDS = ["summary", "description", "status", "updated", "labels", "parent", "issuelinks", "comment"];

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

  const labelsOf = (card) => {
    const area = card.area ? found.boardLabels.find((name) => [`area:${card.area}`, card.area].some((each) => name.toLowerCase() === each.toLowerCase())) : null;
    return [...new Set([...found.besideLabels, ...(area ? [labelName(area)] : [])])];
  };

  /** An epic of this plan's marker, or a new one. */
  async function epic(id, title) {
    const marker = new RegExp(`${markerOf(planId, id)}(?![a-z0-9-])`);
    const known = (await inPlan()).find((entry) => marker.test(entry.body));
    if (known) return { ref: known.ref, url: known.url, made: true };
    const made = await create({ issueType: typeFor(["Epic"]), title, body: footer(context, id), labels: [] });
    return { ...made, made: true };
  }

  /** The issues of this plan, which its label gathers. */
  async function inPlan() {
    return (await search(`project = "${link.id}" AND labels = "${planLabel(planId)}" ORDER BY created ASC`, found.estimateField ? [...FIELDS, found.estimateField] : FIELDS)).map(entryOf);
  }

  return {
    kind: "jira",

    async inspect({ cards, beside, newProject }) {
      if (!KEY.test(link.id) || !cloudId) throw new FilingStop("access", "That is not a Jira project link.");
      let besideLabels = [];
      let besideParent = null;
      if (beside) {
        const issue = unwrap(await call("getJiraIssue", { cloudId, issueIdOrKey: beside, fields: ["summary", "labels", "parent"] }).catch((error) => {
          if (error.tool) throw new FilingStop("beside", `There is no issue ${short(beside, 40)} on Jira that you can read.`);
          throw error;
        }));
        besideLabels = listOf(issue.fields?.labels).filter((label) => !label.startsWith("vera-"));
        besideParent = issue.fields?.parent?.fields?.issuetype?.hierarchyLevel === 1 ? issue.fields.parent.key : null;
      }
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
      return { cannot, estimates: Boolean(found.estimateField), destination: { name: link.name, url: link.url } };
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
      return create({
        issueType,
        title: card.title,
        body,
        labels: labelsOf(card),
        parent,
        extra: found.estimateField && card.estimate != null ? { [found.estimateField]: card.estimate } : null,
      });
    },

    async depend(made, on) {
      for (const other of on) await call("executeWrite", { name: "createJiraIssueLink", cloudId, inputs: { linkType: "Blocks", inwardIssue: other.ref, outwardIssue: made.ref } });
    },

    async relate(made, other) {
      await call("executeWrite", { name: "createJiraIssueLink", cloudId, inputs: { linkType: "Relates", inwardIssue: made.ref, outwardIssue: other.ref } });
    },

    async other(overlap) {
      const data = unwrap(await call("getJiraIssue", { cloudId, issueIdOrKey: overlap.id, fields: found.estimateField ? [...FIELDS, found.estimateField] : FIELDS }).catch((error) => {
        if (error.tool) return null;
        throw error;
      }));
      if (!data?.key) return null;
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

    /** Moves the issue to a done status, one that says it was not done where the workflow has it. */
    async close(entry) {
      if (!reads) throw new FilingStop("denied", "The issue's transitions cannot be read.");
      const data = await read("listJiraIssueTransitions", { issueIdOrKey: entry.ref });
      const done = listOf(data.transitions ?? data).filter((each) => each.to?.statusCategory?.key === "done");
      const transition = done.find((each) => /cancel|won.?t|declin|reject|annull/i.test(`${each.name} ${each.to?.name}`)) ?? done[0];
      if (!transition) throw new FilingStop("denied", "The workflow has no way to close the issue.");
      await call("transitionJiraIssue", { cloudId, issueIdOrKey: entry.ref, transitionId: String(transition.id) });
    },

    async closeMilestone(milestone) {
      await this.close({ ref: milestone.ref });
    },

    async closeContainer(container) {
      await this.close({ ref: container.ref });
    },
  };
}
