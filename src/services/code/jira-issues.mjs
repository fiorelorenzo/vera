// The Jira adapter's part for the cards a run finds (`findings.mjs`, `tracker.mjs` is the contract), as `linear-issues.mjs` is Linear's: read what a new
// issue takes from the one it was found on, search the open ones, create one and relate two. Vera works as the service account the site's administrator
// made. Jira has no id of the caller's choosing, so an issue carries a label that says which finding it is.
import { TrackerError } from "./tracker.mjs";

const TIMEOUT_MS = 15_000;
/** The issue types that hold each kind of finding, the first the project has. */
const TYPES = { bug: ["Bug", "Task"], feature: ["Story", "New Feature", "Task"], improvement: ["Improvement", "Task"], debt: ["Task", "Story"] };
const PRIORITIES = { 1: "Highest", 2: "High", 3: "Medium", 4: "Low" };
const marker = (id) => `vera-${id}`;

/** The card's markdown as Jira's wiki markup, for the little the service writes: bold and links. */
const wiki = (text) => text.replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "[$1|$2]");

/**
 * @param {object} args
 * @param {string} args.api - where the REST API answers, with no trailing slash.
 * @param {string} args.site - the address people open (`https://acme.atlassian.net`).
 * @param {() => string} args.authorization - the whole `authorization` header, read on every request.
 * @param {typeof fetch} [args.fetch]
 */
export function jiraIssues({ api, site, authorization, fetch: send = fetch }) {
  async function call(method, path, body) {
    let res;
    let data;
    try {
      res = await send(`${api}${path}`, { method, headers: { accept: "application/json", authorization: authorization(), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
      data = res.status === 201 || res.status === 200 ? await res.json().catch(() => null) : res.status === 204 ? {} : await res.json().catch(() => ({}));
    } catch (error) {
      throw new TrackerError("transient", `Jira was not reached: ${error.message}`);
    }
    if (res.ok && data !== null) return data;
    // Jira names the field it refuses, so a site that requires one says which.
    const reason = [...(data?.errorMessages ?? []), ...Object.entries(data?.errors ?? {}).map(([field, why]) => `${field}: ${why}`)].join("; ") || `Jira answered ${res.status}`;
    if (res.status === 429) throw new TrackerError("rate-limited", reason, { resetAt: Date.now() + (Number(res.headers.get("retry-after")) || 60) * 1000 });
    if (res.status === 401 || res.status === 403) throw new TrackerError("auth", reason);
    throw new TrackerError(res.status >= 400 && res.status < 500 ? "permanent" : "transient", reason);
  }

  const issueOf = ({ key, fields }) => ({ id: key, identifier: key, title: fields.summary, url: `${site}/browse/${key}` });
  const search = async (jql) => (await call("GET", `/rest/api/3/search/jql?maxResults=20&fields=summary&jql=${encodeURIComponent(jql)}`)).issues.map(issueOf);
  const quoted = (value) => `"${value.replace(/["\\]/g, " ")}"`;

  return {
    /** `teamId` is the project's key, and each of `teamLabels` is the issue type a kind of finding becomes. */
    async readSource(key) {
      const { fields } = await call("GET", `/rest/api/2/issue/${encodeURIComponent(key)}?fields=project,parent`);
      const project = fields.project.key;
      const { issueTypes } = await call("GET", `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`);
      const teamLabels = Object.entries(TYPES).flatMap(([kind, names]) => {
        const type = names.map((name) => issueTypes.find((each) => !each.subtask && each.name.toLowerCase() === name.toLowerCase())).find(Boolean);
        return type ? [{ id: type.id, name: kind, group: null }] : [];
      });
      // The new issue joins the source's epic; a sub-task's parent is no place for it.
      const parent = fields.parent?.fields?.issuetype?.hierarchyLevel > 0 ? fields.parent.key : null;
      return { identifier: key, url: `${site}/browse/${key}`, teamId: project, estimates: false, projectId: parent, milestoneId: null, labels: [], teamLabels };
    },

    searchIssues: ({ teamId, title }) => search(`project = ${quoted(teamId)} AND statusCategory != Done AND summary ~ ${quoted(title.replace(/[^\p{L}\p{N} ]+/gu, " ").trim())}`),

    /** Creates the issue of this `id`, or answers the one already made for it. */
    async createIssue({ id, teamId, title, description, priority, labelIds = [], projectId }) {
      const [known] = await search(`project = ${quoted(teamId)} AND labels = ${quoted(marker(id))}`);
      if (known) return known;
      const [type] = labelIds;
      if (!type) throw new TrackerError("permanent", `the project ${teamId} has no issue type for this kind of finding`);
      // A priority is set only where the project's create screen has one: elsewhere Jira refuses the whole issue.
      const { fields } = await call("GET", `/rest/api/3/issue/createmeta/${encodeURIComponent(teamId)}/issuetypes/${type}`);
      const level = fields.find((field) => field.key === "priority")?.allowedValues?.find((value) => value.name === PRIORITIES[priority]);
      const made = await call("POST", "/rest/api/2/issue", {
        fields: { project: { key: teamId }, issuetype: { id: type }, summary: title, description: wiki(description), labels: [marker(id)], ...(level ? { priority: { id: level.id } } : {}), ...(projectId ? { parent: { key: projectId } } : {}) },
      });
      return { id: made.key, identifier: made.key, title, url: `${site}/browse/${made.key}` };
    },

    /** The outbox's `relate`: Jira keeps one link of a type between two issues, so a second try adds nothing. */
    relate: ({ card, other }) => call("POST", "/rest/api/2/issueLink", { type: { name: "Relates" }, inwardIssue: { key: card }, outwardIssue: { key: other } }),
  };
}
