/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md.
 *
 * The open work of the tracker projects a Vera project links, read with the tools of the tracker's own connector as the signed-in
 * person and never stored: what the tracker no longer lists is gone at the next read. Only the two vendors' own servers are read,
 * so the names below mean what they say. Linear serves two generations of tools (`ListIssues` and `list_issues`); the one the
 * connection lists is used.
 */

/** The trackers read through their own connector here. A `github` link is read by the Settings service (`routes/tenantProjectWork.js`). */
export type TrackerKind = 'linear' | 'jira';

/** A tracker project a Vera project links: `server` is the connector, `id` the Linear project id or the Jira project key. */
export interface TrackerLink {
  server: string;
  kind: TrackerKind;
  id: string;
  name: string;
  url?: string;
  /** Jira: the site (`cloudId`) the key belongs to. */
  site?: string;
}

export interface TrackerItem {
  key: string;
  title: string;
  status: string;
  assignee?: string;
  url?: string;
  updatedAt?: string;
}

export interface TrackerUpdate {
  at?: string;
  author?: string;
  health?: string;
  body: string;
}

export interface TrackerWork {
  items: TrackerItem[];
  /** The tracker holds more open items than are listed. */
  more: boolean;
  /** How many are open, where the tracker says. */
  total?: number;
  /** The latest project update; Jira has none. */
  update?: TrackerUpdate;
}

/** One `tools/call` on the connector, answering the raw MCP result; throws when it cannot be made. */
export type TrackerCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

export const MAX_TRACKER_LINKS: number = 10;
const PAGE = 50;
const PROJECT_PAGES = 4;
const UPDATE_CHARS = 4000;
const OPEN_STATES = ['triage', 'backlog', 'unstarted', 'started'];
export const JIRA_KEY: RegExp = /^[A-Z][A-Z0-9_]{0,31}$/;

export function trackerKind(url: unknown): TrackerKind | null {
  if (typeof url !== 'string') {
    return null;
  }
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'mcp.linear.app') {
    return 'linear';
  }
  return host === 'mcp.atlassian.com' ? 'jira' : null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;
/** A name a tracker answers either as the string itself or as `{ name }` / `{ displayName }`. */
const named = (value: unknown): string | undefined =>
  isObject(value) ? (text(value.name) ?? text(value.displayName)) : text(value);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);

function parsed(value: string): unknown {
  const fenced = /```json\s*([\s\S]*?)```/.exec(value);
  try {
    return JSON.parse(fenced ? fenced[1] : value);
  } catch {
    return undefined;
  }
}

/** The data of a tool result: its structured content, else the JSON its text holds. */
export function resultData(raw: unknown): unknown {
  if (!isObject(raw) || raw.isError === true) {
    throw new Error('The tracker answered with an error');
  }
  if (isObject(raw.structuredContent)) {
    return raw.structuredContent;
  }
  for (const part of list(raw.content)) {
    const data = part.type === 'text' ? parsed(String(part.text ?? '')) : undefined;
    if (data !== undefined) {
      return data;
    }
  }
  throw new Error('The tracker answered in a form this page does not read');
}

const read = async (call: TrackerCall, tool: string, args: Json): Promise<Json> => {
  const data = resultData(await call(tool, args));
  if (!isObject(data)) {
    return { items: data };
  }
  /* Atlassian answers its payload one level down, in `data`. */
  return isObject(data.data) ? data.data : data;
};

const linearItem = (issue: Json): TrackerItem => ({
  key: text(issue.identifier) ?? text(issue.id) ?? '',
  title: text(issue.title) ?? '',
  status: named(issue.status) ?? named(issue.state) ?? '',
  assignee: named(issue.assignee),
  url: text(issue.url),
  updatedAt: text(issue.updatedAt),
});

const updateOf = (update: Json | undefined): TrackerUpdate | undefined => {
  const body = text(update?.body);
  return update && body
    ? {
        at: text(update.createdAt),
        author: named(update.author) ?? named(update.user),
        health: text(update.health),
        body: body.slice(0, UPDATE_CHARS),
      }
    : undefined;
};

/** The person's Linear projects, the most recently touched first. */
export async function listLinearProjects(
  tools: ReadonlySet<string>,
  call: TrackerCall,
): Promise<Array<{ id: string; name: string }>> {
  const found: Json[] = [];
  if (tools.has('ListProjects')) {
    for (let page = 0; page < PROJECT_PAGES; page += 1) {
      const data = await read(call, 'ListProjects', {
        view: { type: 'All' },
        limit: PAGE,
        skip: page * PAGE,
        orderBy: 'updatedAt',
        orderDirection: 'DESC',
        select: { name: true },
      });
      found.push(...list(data.projects));
      if (list(data.projects).length < PAGE) {
        break;
      }
    }
  } else {
    const data = await read(call, 'list_projects', { limit: PAGE, orderBy: 'updatedAt' });
    found.push(...list(data.projects ?? data.items));
  }
  return found.flatMap((project) => {
    const id = text(project.id);
    const name = text(project.name);
    return id && name ? [{ id, name }] : [];
  });
}

async function linearWork(
  link: TrackerLink,
  tools: ReadonlySet<string>,
  call: TrackerCall,
): Promise<TrackerWork> {
  if (tools.has('ListIssues')) {
    const [issues, updates] = await Promise.all([
      read(call, 'ListIssues', {
        view: { type: 'Project', projectId: link.id },
        filter: { statusType: { $is: OPEN_STATES } },
        limit: PAGE,
        orderBy: 'updatedAt',
        orderDirection: 'DESC',
        select: {
          identifier: true,
          title: true,
          status: true,
          assignee: true,
          url: true,
          updatedAt: true,
        },
      }),
      read(call, 'ListProjectUpdates', {
        parent: { type: 'Project', id: link.id },
        filters: { mode: 'latest' },
        limit: 1,
      }).catch(() => ({}) as Json),
    ]);
    const items = list(issues.issues).map(linearItem);
    const total = typeof issues.totalCount === 'number' ? issues.totalCount : undefined;
    return {
      items,
      total,
      more: total != null && total > items.length,
      update: updateOf(list(updates.updates)[0]),
    };
  }
  /** `list_issues` filters by one state at a time, so each open type is its own call. */
  const [pages, updates] = await Promise.all([
    Promise.all(
      OPEN_STATES.map((state) =>
        read(call, 'list_issues', {
          project: link.id,
          state,
          limit: PAGE,
          orderBy: 'updatedAt',
        }),
      ),
    ),
    read(call, 'get_status_updates', { type: 'project', project: link.id, limit: 1 }).catch(
      () => ({}) as Json,
    ),
  ]);
  const items = pages
    .flatMap((data) => list(data.issues ?? data.items))
    .map(linearItem)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return {
    items: items.slice(0, PAGE),
    more: items.length > PAGE || pages.some((data) => data.hasNextPage === true),
    update: updateOf(list(updates.statusUpdates ?? updates.updates)[0]),
  };
}

async function jiraSites(call: TrackerCall): Promise<Array<{ id: string; url?: string }>> {
  const data = await read(call, 'getAccessibleAtlassianResources', {});
  return list(data.items ?? data.resources).flatMap((site) => {
    const id = text(site.id) ?? text(site.cloudId);
    return id ? [{ id, url: text(site.url)?.replace(/\/+$/, '') }] : [];
  });
}

const jiraIssues = (data: Json): Json[] =>
  list(isObject(data.issues) ? data.issues.nodes : data.issues);

const jiraSearch = (call: TrackerCall, site: string, jql: string, maxResults: number) =>
  read(call, 'searchJiraIssuesUsingJql', {
    cloudId: site,
    jql,
    fields: ['summary', 'status', 'assignee', 'updated', 'project'],
    maxResults,
  });

/** The Jira project of `key` on the first of the person's sites that has it, or null. */
export async function findJiraProject(
  key: string,
  call: TrackerCall,
): Promise<{ id: string; name: string; site: string; url?: string } | null> {
  if (!JIRA_KEY.test(key)) {
    return null;
  }
  for (const site of await jiraSites(call)) {
    const data = await jiraSearch(call, site.id, `project = "${key}"`, 1).catch(() => null);
    const issue = data && jiraIssues(data)[0];
    if (issue) {
      const fields = isObject(issue.fields) ? issue.fields : {};
      return {
        id: key,
        name: named(fields.project) ?? key,
        site: site.id,
        url: site.url && `${site.url}/browse/${key}`,
      };
    }
  }
  return null;
}

async function jiraWork(link: TrackerLink, call: TrackerCall): Promise<TrackerWork> {
  if (!link.site || !JIRA_KEY.test(link.id)) {
    throw new Error('Not a Jira link');
  }
  const data = await jiraSearch(
    call,
    link.site,
    `project = "${link.id}" AND statusCategory != Done ORDER BY updated DESC`,
    PAGE,
  );
  const base = link.url?.replace(/\/browse\/[^/]*$/, '');
  const items = jiraIssues(data).map((issue) => {
    const fields = isObject(issue.fields) ? issue.fields : {};
    const key = text(issue.key) ?? '';
    return {
      key,
      title: text(fields.summary) ?? '',
      status: named(fields.status) ?? '',
      assignee: named(fields.assignee),
      url: base ? `${base}/browse/${key}` : undefined,
      updatedAt: text(fields.updated),
    };
  });
  return { items, more: data.isLast === false || text(data.nextPageToken) != null };
}

export function readTrackerWork(
  link: TrackerLink,
  tools: ReadonlySet<string>,
  call: TrackerCall,
): Promise<TrackerWork> {
  return link.kind === 'jira' ? jiraWork(link, call) : linearWork(link, tools, call);
}
