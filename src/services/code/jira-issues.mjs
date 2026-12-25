// The Jira adapter's part for the cards a run finds (`findings.mjs`, `tracker.mjs` is the contract), as `linear-issues.mjs` is Linear's: read what a new
// issue takes from the one it was found on, search the open ones, create one and relate two. Vera works as the service account the site's administrator
// made. Jira has no id of the caller's choosing, so an issue carries a label that says which finding it is.
import { jiraCall } from "./jira-api.mjs";
import { TrackerError } from "./tracker.mjs";

/** The issue types that hold each kind of finding, the first the project has. */
const TYPES = { bug: ["Bug", "Task"], feature: ["Story", "New Feature", "Task"], improvement: ["Improvement", "Task"], debt: ["Task", "Story"] };
const PRIORITIES = { 1: "Highest", 2: "High", 3: "Medium", 4: "Low" };
const marker = (id) => `vera-${id}`;
/** A label's id beside the issue types', which are what `createIssue` is otherwise given. */
const LABEL = "label:";

/** The card's markdown as Jira's wiki markup, for the little the service writes: bold and links. */
export const wiki = (text) => text.replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "[$1|$2]");

/**
 * @param {object} args
 * @param {string} args.api - where the REST API answers, with no trailing slash.
 * @param {string} args.site - the address people open (`https://acme.atlassian.net`).
 * @param {() => string} args.authorization - the whole `authorization` header, read on every request.
 * @param {typeof fetch} [args.fetch]
 * @param {ReturnType<typeof jiraCall>} [args.call] - the adapter's own requests, in place of `api`, `authorization` and `fetch`.
 */
export function jiraIssues({ api, site, authorization, fetch: send = fetch, call = jiraCall({ api, authorization, fetch: send }) }) {
  // An issue is known by its number, which a move to another project keeps; its key does not.
  const issueOf = ({ id, key, fields }) => ({ id: id ?? key, identifier: key, title: fields.summary, url: `${site}/browse/${key}` });
  const search = async (jql) => (await call("GET", `/rest/api/3/search/jql?maxResults=20&fields=summary&jql=${encodeURIComponent(jql)}`)).issues.map(issueOf);
  /** A number is an issue's id, anything else its key. */
  const ref = (value) => (/^\d+$/.test(value) ? { id: value } : { key: value });
  const quoted = (value) => `"${value.replace(/["\\]/g, " ")}"`;

  return {
    /** `teamId` is the project's key, and each of `teamLabels` is the issue type a kind of finding becomes. */
    async readSource(key) {
      const { key: name = key, fields } = await call("GET", `/rest/api/2/issue/${encodeURIComponent(key)}?fields=project,parent,labels`);
      const project = fields.project.key;
      const { issueTypes } = await call("GET", `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`);
      const teamLabels = Object.entries(TYPES).flatMap(([kind, names]) => {
        const type = names.map((name) => issueTypes.find((each) => !each.subtask && each.name.toLowerCase() === name.toLowerCase())).find(Boolean);
        return type ? [{ id: type.id, name: kind, group: null }] : [];
      });
      // The new issue joins the source's epic; a sub-task's parent is no place for it.
      const parent = fields.parent?.fields?.issuetype?.hierarchyLevel > 0 ? fields.parent.key : null;
      // A client reads what is filed on their site, so a run's words go there only on a yes, unless the project says `auto` (`findings.mjs`).
      return { identifier: name, url: `${site}/browse/${name}`, public: true, teamId: project, estimates: false, projectId: parent, milestoneId: null, labels: (fields.labels ?? []).map((label) => ({ id: `${LABEL}${label}`, name: label, group: null })), teamLabels };
    },

    searchIssues: ({ teamId, title }) => search(`project = ${quoted(teamId)} AND statusCategory != Done AND summary ~ ${quoted(title.replace(/[^\p{L}\p{N} ]+/gu, " ").trim())}`),

    /** Creates the issue of this `id`, or answers the one already made for it. */
    async createIssue({ id, teamId, title, description, priority, labelIds = [], projectId }) {
      const [known] = await search(`project = ${quoted(teamId)} AND labels = ${quoted(marker(id))}`);
      if (known) return known;
      const type = labelIds.find((each) => !each.startsWith(LABEL));
      if (!type) throw new TrackerError("permanent", `the project ${teamId} has no issue type for this kind of finding`);
      const labels = [marker(id), ...labelIds.filter((each) => each.startsWith(LABEL)).map((each) => each.slice(LABEL.length))];
      // A priority is set only where the project's create screen has one: elsewhere Jira refuses the whole issue.
      const { fields } = await call("GET", `/rest/api/3/issue/createmeta/${encodeURIComponent(teamId)}/issuetypes/${type}`);
      const level = fields.find((field) => field.key === "priority")?.allowedValues?.find((value) => value.name === PRIORITIES[priority]);
      const made = await call("POST", "/rest/api/2/issue", {
        fields: { project: { key: teamId }, issuetype: { id: type }, summary: title, description: wiki(description), labels, ...(level ? { priority: { id: level.id } } : {}), ...(projectId ? { parent: { key: projectId } } : {}) },
      });
      return { id: made.id ?? made.key, identifier: made.key, title, url: `${site}/browse/${made.key}` };
    },

    /** The outbox's `relate`: Jira keeps one link of a type between two issues, so a second try adds nothing. */
    relate: ({ card, other }) => call("POST", "/rest/api/2/issueLink", { type: { name: "Relates" }, inwardIssue: ref(card), outwardIssue: ref(other) }),
  };
}
