// Jira Cloud as a tracker (`tracker.mjs` is the contract), through a service account the site's administrator made (docs/develop/servers/code.md, "Cards of
// Jira"). A card is an issue, known by its number. A client reads what is written here, so nothing of a run's own words is: the issue has one status
// comment, made of the service's sentences in the card's language (`language.mjs`), and the project's transitions. How a delegation is learned
// is `jira-intake.mjs`.
import { jiraCall } from "./jira-api.mjs";
import { jiraIssues, wiki } from "./jira-issues.mjs";
import { byLabel } from "./project-of.mjs";
import { TrackerError } from "./tracker.mjs";

const API = "https://api.atlassian.com/ex/jira";
/** The notice each thing told to the owner alone is (`codeNotice` in `services/notify/notifications.mjs`). */
export const JIRA_NOTICES = Object.freeze({ noTransition: "notMoved", failed: "workFailed", edited: "edited" });

/** Marks on a comment of the account's own: the status comment, and one posted for a write of the outbox. */
const STATUS = "vera.status";
const COMMENT = "vera.comment";
const PRIORITIES = { Highest: 1, High: 2, Medium: 3, Low: 4, Lowest: 4 };
const FIELDS = "assignee,status,resolution,project,summary,description,priority,created,creator,labels,duedate,issuelinks";
const labelsOf = (issue) => (issue.fields.labels ?? []).map((name) => ({ name, group: null }));
/** The issues that block this one and are not done: the inward side of a `Blocks` link, whatever the site calls its type. */
const blockersOf = (issue) =>
  (issue.fields.issuelinks ?? [])
    .filter(({ type, inwardIssue }) => inwardIssue && (same(type.name, "Blocks") || same(type.inward, "is blocked by")) && inwardIssue.fields.status.statusCategory.key !== "done")
    .map(({ inwardIssue }) => ({ id: inwardIssue.id, identifier: inwardIssue.key }));
const MAX_PAGES = 20;
const PAGE = 100;
/** How many pages of ready cards one look reads. */
const READY_PAGES = 2;
/** How long it is remembered whether a project has a status of its own for its backlog. */
const BOARD_KEPT_MS = 3600_000;

const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();

/** An ADF document's text, a mention as `@name`. */
export function textOfAdf(node) {
  if (!node) return "";
  if (node.type === "text") return node.text;
  if (node.type === "mention") return node.attrs?.text ?? "@";
  if (node.type === "hardBreak") return "\n";
  const inner = (node.content ?? []).map(textOfAdf);
  return ["doc", "bulletList", "orderedList"].includes(node.type) ? inner.join("\n") : inner.join("");
}
/** The account ids an ADF document mentions. */
export const mentionsOf = (node) => (node?.type === "mention" ? [node.attrs?.id] : (node?.content ?? []).flatMap(mentionsOf));

const adf = (text, url) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }, ...(url ? [{ type: "text", text: " " }, { type: "text", text: url, marks: [{ type: "link", attrs: { href: url } }] }] : [])] }],
});

/**
 * @param {object} args
 * @param {string} args.site - the address people open (`https://acme.atlassian.net`).
 * @param {() => string} args.token - the service account's scoped API token, read on every request.
 * @param {{ team: string, repos: { repo: string }[], states?: { started?: string, review?: string, done?: string }, language?: string }[]} args.projects - this installation's.
 * @param {string[]} [args.delegators] - the account ids of who may start work: only their comments reach a run.
 * @param {(language?: string) => Record<string, (url?: string) => string>} args.words - the status sentences of a language tag, English where it has none.
 * @param {(tell: "noTransition" | "failed", subject: string) => void} [args.tellOwner] - what the client is not to read, with what it is about.
 * @param {typeof fetch} [args.fetch]
 */
export function createJira({ site, token, projects, delegators = [], words, tellOwner = () => {}, fetch: send = fetch, now = Date.now }) {
  const home = site.replace(/\/+$/, "");
  let cloud = null;
  const api = async () => {
    if (!cloud) {
      let id;
      try {
        ({ cloudId: id } = await (await send(`${home}/_edge/tenant_info`, { signal: AbortSignal.timeout(15_000) })).json());
      } catch (error) {
        throw new TrackerError("transient", `${home} did not say its cloud id: ${error.message}`);
      }
      if (!id) throw new TrackerError("transient", `${home} did not say its cloud id`);
      cloud = `${API}/${id}`;
    }
    return cloud;
  };
  const call = jiraCall({ api, authorization: () => `Bearer ${token()}`, fetch: send, now });
  const issues = jiraIssues({ site: home, call });
  const listed = new Set(delegators);
  /** A comment of a listed person that nobody else has edited since. */
  const trusted = (comment) => listed.has(comment.author?.accountId) && listed.has((comment.updateAuthor ?? comment.author).accountId);
  let self = null;
  const me = async () => (self ??= (await call("GET", "/rest/api/3/myself")).accountId);
  /** A site without Jira Software has no `Rank` to order by: found out once. */
  let unranked = false;
  /** By project key, whether it has a status called Backlog, which is what tells its backlog from what is to do. */
  const boards = new Map();
  /** Reads that for the projects that take ready cards and name no status for them, once an hour. */
  async function learnBoards() {
    for (const { team, takeReady, states } of projects) {
      const key = team?.toUpperCase();
      if (!takeReady || states?.ready || now() - boards.get(key)?.at < BOARD_KEPT_MS) continue;
      try {
        const types = await call("GET", `/rest/api/3/project/${encodeURIComponent(key)}/statuses`);
        boards.set(key, { at: now(), backlog: types.some((type) => type.statuses.some((status) => same(status.name, "Backlog"))) });
      } catch (error) {
        // A project that is not to be seen takes no ready card; it must not stop the others' cards from being read.
        if (error.kind !== "permanent") throw error;
      }
    }
  }
  /**
   * Whether the issue is to do, and not in the backlog: in the status the project names, else any of the To Do category but the backlog's and
   * triage's, where the project has a backlog status. Undefined before that has been read.
   */
  function readyOf(issue, project) {
    const { status } = issue.fields;
    if (status.statusCategory.key !== "new") return false;
    if (project?.states?.ready) return same(status.name, project.states.ready);
    const board = boards.get(issue.fields.project.key.toUpperCase());
    return board && board.backlog && !same(status.name, "Backlog") && !same(status.name, "Triage");
  }

  const issuePath = (card) => `/rest/api/3/issue/${encodeURIComponent(card)}`;
  const read = (card, fields = FIELDS) => call("GET", `${issuePath(card)}?fields=${fields}`);
  /** The project of an issue's key and labels; the first of its key where the labels do not say, whose words and transitions then serve. */
  const projectOf = (issue) => {
    const own = projects.filter((project) => same(project.team, issue.fields.project.key));
    return byLabel(own, labelsOf(issue)).project ?? own[0];
  };

  /** A page of an issue's comments, newest first. */
  const commentPage = (card, from = 0) => call("GET", `${issuePath(card)}/comment?orderBy=-created&maxResults=${PAGE}&startAt=${from}&expand=properties`);
  const comments = async (card) => (await commentPage(card)).comments;
  /** The account's own comment with this property, or undefined: anybody else can set one too. */
  async function own(card, key, value) {
    const id = await me();
    for (let page = 0, from = 0; page < MAX_PAGES; page += 1, from += PAGE) {
      const { comments: some, total = 0 } = await commentPage(card, from);
      const found = some.find((comment) => comment.author?.accountId === id && comment.properties?.some((property) => property.key === key && (value === undefined || property.value?.id === value)));
      if (found || from + PAGE >= total) return found;
    }
  }

  /** The one status comment says the latest thing. */
  async function status({ card, say, url, about, language }) {
    const project = projectOf(await read(card, "project,labels"));
    const set = project?.language === "auto" ? undefined : project?.language;
    const body = adf(words(language ?? set)[say](about), url);
    const kept = await own(card, STATUS);
    if (kept) await call("PUT", `${issuePath(card)}/comment/${kept.id}`, { body });
    else await call("POST", `${issuePath(card)}/comment`, { body, properties: [{ key: STATUS, value: {} }] });
  }

  /** The project's transition of that name, taken once. One that is not there is the owner's to hear of, and nothing is written on the card. */
  async function transition(card, phase = "done") {
    const issue = await read(card, "project,status,summary,labels");
    const name = projectOf(issue)?.states?.[phase];
    if (!name || same(issue.fields.status.name, name)) return;
    const { transitions } = await call("GET", `${issuePath(card)}/transitions`);
    const found = transitions.find((each) => same(each.to?.name, name)) ?? transitions.find((each) => same(each.name, name));
    if (!found) return tellOwner("noTransition", issue.fields.summary ?? name);
    await call("POST", `${issuePath(card)}/transitions`, { transition: { id: found.id } });
  }

  /** Whether an address is a pull request's or a branch's of a repository this site's projects work: nothing else is linked on a client's card. */
  const ofARepo = (url) => projects.some((project) => project.repos.some(({ repo }) => url.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/`)));

  /** The latest entry of an issue's changelog with an item that `matches`, or undefined. */
  async function latestChange(card, matches) {
    const path = `${issuePath(card)}/changelog?maxResults=${PAGE}`;
    let page = await call("GET", path);
    // Oldest first: the latest changes are on the last page.
    let start = Math.max(0, (page.total ?? 0) - PAGE);
    if (start) page = await call("GET", `${path}&startAt=${start}`);
    for (let pages = 0; ; pages += 1) {
      const change = page.values.findLast((history) => history.items.some(matches));
      if (change || !start || pages >= MAX_PAGES) return change;
      start = Math.max(0, start - PAGE);
      page = await call("GET", `${path}&startAt=${start}`);
    }
  }

  return {
    ...issues,
    /** A merged pull request finishes an issue here: nothing else moves it. */
    closesOnMerge: true,

    /**
     * What a write of the outbox becomes. The words other parts of the service write for a tracker are a run's, or about one, so of those only a
     * link to its work, a relation, a repeated finding and a run's failure (told to the owner) do anything.
     */
    async write(entry) {
      const { kind, card, key = "" } = entry;
      if (entry.say) return status(entry);
      if (kind === "state") return transition(card, entry.to);
      if (kind === "relate") return issues.relate(entry);
      if (kind === "link" && ofARepo(entry.url)) return call("POST", `${issuePath(card)}/remotelink`, { globalId: `vera:${entry.url}`, object: { url: entry.url, title: new URL(entry.url).pathname.slice(1) } });
      if (key.endsWith("/same") && !(await own(card, COMMENT, entry.id))) return call("POST", `/rest/api/2/issue/${encodeURIComponent(card)}/comment`, { body: wiki(entry.body), properties: [{ key: COMMENT, value: { id: entry.id } }] });
      if (key.endsWith("/failed")) {
        tellOwner("failed", entry.content?.body ?? entry.body);
        return status({ card, say: "failed", language: entry.language });
      }
    },

    /** Every write above can be repeated. */
    exists: async () => false,

    async check() {
      self = null;
      await me();
    },

    me,

    /** Every issue `jql` finds, oldest change first; `complete` false when there were more than are read in one go. */
    async search(jql, pages = MAX_PAGES) {
      const found = [];
      let next;
      for (let page = 0; page < pages; page += 1) {
        const data = await call("GET", `/rest/api/3/search/jql?maxResults=${PAGE}&fields=${FIELDS},updated&jql=${encodeURIComponent(jql)}${next ? `&nextPageToken=${encodeURIComponent(next)}` : ""}`);
        found.push(...data.issues);
        next = data.nextPageToken;
        if (data.isLast || !next) return { issues: found, complete: true };
      }
      return { issues: found, complete: false };
    },

    /** The last change that gave the issue to the account: `{ id, by }`. One created already assigned is its creator's. */
    async delegationOf(issue) {
      const id = await me();
      const change = await latestChange(issue.id, (item) => (item.fieldId ?? item.field) === "assignee" && item.to === id);
      return change ? { id: change.id, by: change.author?.accountId } : { id: `created-${issue.id}`, by: issue.fields.creator?.accountId };
    },

    /** Who last changed this field of the issue: `{ id, by }`, or null. */
    async changeOf(card, field) {
      const change = await latestChange(card, (item) => (item.fieldId ?? item.field) === field);
      return change ? { id: change.id, by: change.author?.accountId } : null;
    },

    /** The comments that mention the account and are not its own, oldest first: `{ id, by, at, text }`, the mention itself taken out. */
    async mentions(card) {
      const id = await me();
      return (await comments(card))
        .filter((comment) => comment.author?.accountId !== id && mentionsOf(comment.body).includes(id) && (!comment.updateAuthor || comment.updateAuthor.accountId === comment.author?.accountId || listed.has(comment.updateAuthor.accountId)))
        .map((comment) => ({ id: comment.id, by: comment.author?.accountId, at: Date.parse(comment.created), text: textOfAdf(withoutMention(comment.body, id)).trim() }))
        .reverse();
    },

    /** What the intake and the board read of an issue, from a search or from the issue itself. */
    cardOf(issue, account) {
      const { fields } = issue;
      const project = projectOf(issue);
      const closed = fields.status.statusCategory.key === "done";
      return {
        id: issue.id,
        identifier: issue.key,
        title: fields.summary,
        words: { title: fields.summary, description: textOfAdf(fields.description) },
        team: fields.project.key,
        teamKey: fields.project.key,
        labels: labelsOf(issue),
        state: fields.status.name,
        delegated: fields.assignee?.accountId === account,
        assignees: fields.assignee && fields.assignee.accountId !== account ? [fields.assignee.accountId] : [],
        ready: readyOf(issue, project),
        closed,
        // Jira has no status of its own for a cancelled card: closed, and not as this project's finished work.
        canceled: closed && !same(fields.status.name, project?.states?.done) && fields.resolution?.name !== "Done",
        priority: PRIORITIES[fields.priority?.name] ?? 0,
        createdAt: new Date(fields.created).toISOString(),
        due: fields.duedate ?? null,
        blockedBy: blockersOf(issue),
      };
    },

    /** What `jql` finds, in the board's rank where the site ranks (`ranked`). */
    async ranked(jql, pages) {
      if (!unranked) {
        try {
          return { ...(await this.search(`${jql} ORDER BY Rank ASC`, pages)), ranked: true };
        } catch (error) {
          if (error.kind !== "permanent") throw error;
        }
      }
      const found = await this.search(jql, pages);
      unranked = true;
      return found;
    },

    /** Many issues at once by id, with each one's place in the board's rank among them where the site ranks. */
    async readCards(cards) {
      const account = await me();
      await learnBoards();
      const { issues: found, ranked } = await this.ranked(`id in (${cards.join(",")})`);
      return new Map(found.map((issue, position) => [issue.id, { ...this.cardOf(issue, account), ...(ranked ? { position } : {}) }]));
    },

    /** The issues of the projects in a status of the To Do category; `complete` false where there were more than are read. */
    async readyCards(own) {
      const account = await me();
      await learnBoards();
      const keys = [...new Set(own.map(({ team }) => JSON.stringify(team.toUpperCase())))];
      const { issues: found, complete, ranked } = await this.ranked(`project in (${keys.join(",")}) AND statusCategory = "To Do"`, READY_PAGES);
      return { cards: found.map((issue, position) => ({ ...this.cardOf(issue, account), ...(ranked ? { position } : {}) })), complete };
    },

    /** Whether the issue was assigned to the account after it last changed status: it had it where it is, whatever became of that. */
    async vet(card) {
      const id = await me();
      const toMe = (item) => (item.fieldId ?? item.field) === "assignee" && item.to === id;
      const change = await latestChange(card, (item) => (item.fieldId ?? item.field) === "status" || toMe(item));
      return { takenBefore: Boolean(change?.items.some(toMe)) };
    },

    /** Assigns the issue to the account, which is how a person delegates it; `previous` is who had it. */
    async take(card) {
      const account = await me();
      const { fields } = await read(card, "assignee");
      await call("PUT", `${issuePath(card)}/assignee`, { accountId: account });
      return { previous: fields.assignee?.accountId === account ? null : (fields.assignee?.accountId ?? null) };
    },

    /** Gives the assignment back to who had it, where the account has it: somebody else's is left. */
    async giveBack(card, previous = null) {
      const { fields } = await read(card, "assignee");
      if (fields.assignee?.accountId !== (await me())) return;
      await call("PUT", `${issuePath(card)}/assignee`, { accountId: previous });
    },

    async readCard(card) {
      await learnBoards();
      let issue;
      try {
        issue = await read(card);
      } catch (error) {
        // Deleted, or out of the account's sight: the card is over.
        if (error.status !== 404) throw error;
        return { delegated: false, closed: true, canceled: true, priority: 0, createdAt: new Date(now()).toISOString() };
      }
      return this.cardOf(issue, await me());
    },

    async describeCard(card) {
      const issue = await read(card, "summary,description,status");
      const said = (await comments(card)).filter(trusted).slice(0, 30).reverse();
      return { id: issue.key, title: issue.fields.summary, description: textOfAdf(issue.fields.description), url: `${home}/browse/${issue.key}`, state: issue.fields.status.name, comments: said.map((comment) => ({ body: textOfAdf(comment.body), createdAt: comment.created, by: comment.author?.displayName ?? null })) };
    },

    async unarchived() {
      return { total: 0, closed: [] };
    },
  };
}

/** The document without the mention of `id`. */
function withoutMention(node, id) {
  if (!node?.content) return node;
  return { ...node, content: node.content.filter((child) => !(child.type === "mention" && child.attrs?.id === id)).map((child) => withoutMention(child, id)) };
}
