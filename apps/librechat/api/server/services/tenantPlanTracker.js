/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/planning.md, "Whose access", in the Vera repo.
 *
 * What the planning service reads and writes for a plan, always as the plan's person: the tracker projects the plan's Vera
 * project links, through the person's own connector (Linear, Jira) or sign-in to the installation's GitHub App (asked of the
 * Settings service), and the project's pages (the projects service), where no tracker is linked. The planning service names a
 * person, a project and one of its links; a tool outside the lists below, a link the project does not have, a person whose
 * access ended and an address that is not theirs are refused. A tool an administrator denied is never called; one that asks
 * in a chat runs, since the person said yes to the plan it comes from.
 */
const { resultData, listLinearProjects, findJiraProject } = require('@librechat/api');
const { createPlanBounds } = require('./tenantPlanBounds');

const ID = /^[0-9a-f]{24}$/;
const SERVER_NAME = /^[A-Za-z0-9 ._-]{1,100}$/;
const VOICE = /^[A-Za-z0-9._-]{1,100}$/;
const LINK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const PAGE_PATH = /^[a-z0-9-]{1,40}\/[a-z0-9-]{1,120}\.md$/;
const CALL_TIMEOUT_MS = 25_000;
const PAGE_TIMEOUT_MS = 15_000;
/** How long a member's own view of a linked project is taken as still theirs. */
const SEEN_MS = 5 * 60_000;
const MOST_SEEN = 1000;
const ERROR_TEXT = 1000;

const names = (text) => new Set(text.trim().split(/\s+/));
/** What a plan reads and writes on each connector, by the vendor's own names. */
const TOOLS = {
  linear: names(`
    ListIssues list_issues list_milestones ListIssueLabels list_issue_labels ListProjects RetrieveEntities GetCurrentUser
    CreateIssue UpdateIssue CreateProject DeleteProject CreateProjectMilestone DeleteProjectMilestone PostComment`),
  jira: names(`
    searchJiraIssuesUsingJql getJiraIssue listJiraIssueComments createJiraIssue editJiraIssue addOrEditJiraIssueComment
    transitionJiraIssue executeRead executeWrite`),
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const lower = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

const refusal = (status, state, error, extra) => ({ status, body: { error, state, ...extra } });

/** The planning service's request, or the reason it is refused. */
function parseRequest(body) {
  const { op, userId, email, project } = body ?? {};
  if (
    !['links', 'call', 'page'].includes(op) ||
    !ID.test(userId ?? '') ||
    !ID.test(project ?? '')
  ) {
    return { error: 'op, userId and project are required' };
  }
  if (typeof email !== 'string' || email === '') {
    return { error: 'email is required' };
  }
  const { plan, voice } = body;
  if (voice !== undefined && !VOICE.test(voice)) {
    return { error: '`voice` is the id of an agent' };
  }
  if (op === 'links') {
    return { op, userId, email, project, voice };
  }
  if (op === 'page') {
    const { action, path, content, base } = body;
    if (!['read', 'write', 'delete'].includes(action) || !PAGE_PATH.test(path ?? '')) {
      return { error: 'action and path are required' };
    }
    if (action === 'write' && typeof content !== 'string') {
      return { error: 'content is required' };
    }
    if (action === 'delete' && typeof base !== 'string') {
      return { error: 'base is required' };
    }
    return { op, userId, email, project, action, path, content, base: base ?? null };
  }
  const { server, id, tool, args = {} } = body;
  if (plan !== undefined && !/^plan-[0-9a-f]{16}$/.test(plan)) {
    return { error: 'plan is the id of a plan' };
  }
  if (!SERVER_NAME.test(server ?? '') || !LINK_ID.test(id ?? '') || typeof tool !== 'string') {
    return { error: 'server, id and tool are required' };
  }
  if (!isObject(args)) {
    return { error: 'args is an object' };
  }
  return { op, userId, email, project, server, id, tool, args, plan, voice };
}

/** What a tool answered, as `{ data }`, or the tracker's own words when it refused. */
function answerOf(raw) {
  const text = () =>
    (Array.isArray(raw?.content) ? raw.content : [])
      .filter((part) => part?.type === 'text')
      .map((part) => part.text)
      .join('\n');
  if (raw?.isError === true) {
    const said = text().slice(0, ERROR_TEXT);
    if (/rate.?limit|too many requests|\b429\b/i.test(said)) {
      return refusal(429, 'rate_limited', said);
    }
    return { status: 200, body: { toolError: said || 'the tracker refused' } };
  }
  try {
    const data = resultData(raw);
    return { status: 200, body: { data: Array.isArray(data) ? { items: data } : data } };
  } catch {
    return { status: 200, body: { data: { text: text().slice(0, ERROR_TEXT) } } };
  }
}

/** Why a connection or a call did not get through, as the planning service is told. */
function failureOf(error) {
  if (error?.state === 'needs_sign_in') {
    return refusal(409, 'needs_sign_in', 'Sign in to the connector again.');
  }
  if (error?.state === 'denied') {
    return refusal(403, 'denied', error.message);
  }
  if (error?.name === 'TimeoutError') {
    return refusal(504, 'timeout', 'The tracker did not answer in time.');
  }
  return refusal(502, 'error', 'The tracker could not be reached.');
}

/**
 * @param {object} deps
 * @param {(userId: string) => Promise<object | null>} deps.getUser - `email role accessEndedAt`.
 * @param {(user: { id: string }) => Promise<{ req: object, setup: object } | null>} deps.contextOf
 * @param {(userId: string, projectId: string) => Promise<object | null>} deps.getProject - with `access` for a member.
 * @param {(user: object, setup: object) => Map<string, { kind: string }>} deps.trackerServers
 * @param {Function} deps.connectionOf
 * @param {() => boolean} deps.githubAvailable
 * @param {(user: object, method: string, path: string, body?: object) => Promise<{ status: number, body: object }>} deps.githubCall
 * @param {() => ({ url: string, token: string } | null)} deps.projectsService
 * @param {(user: object, options: object) => object} deps.identityHeaders
 * @param {(user: object) => boolean} deps.isGuest
 * @param {(user: object, voice: string | undefined) => Promise<Set<string> | undefined>} deps.offForVoice - the services
 * the person turned off for the voice the plan is made in (`tenantVera.js`).
 */
function createPlanTracker(deps) {
  const { fetch: send = fetch, now = Date.now } = deps;
  /** `userId|server|id` -> when the person's own connector last listed it. */
  const seen = new Map();
  const refused = createPlanBounds({
    now,
    dataOf: (raw) => (raw?.isError === true ? null : (answerOf(raw).body.data ?? null)),
  });

  /** The member's own connector lists the owner's linked project: a member is shown and writes only what they reach. */
  async function memberSees(userId, link, tools, call) {
    const key = `${userId}|${link.server}|${link.id}`;
    if (now() - seen.get(key) < SEEN_MS) {
      return true;
    }
    const found =
      link.kind === 'linear'
        ? (await listLinearProjects(tools, call)).some((each) => each.id === link.id)
        : (await findJiraProject(link.id, call)) != null;
    if (found) {
      if (seen.size >= MOST_SEEN) {
        seen.clear();
      }
      seen.set(key, now());
    }
    return found;
  }

  async function openMcp(context, link, member) {
    const { req, setup, off } = context;
    /* What the person turned off for the plan's voice is neither read nor written for it. */
    if (off?.has(link.server)) {
      return { state: 'no_access' };
    }
    if (deps.trackerServers(req.user, setup).get(link.server)?.kind !== link.kind) {
      return { state: 'no_access' };
    }
    const connection = await deps.connectionOf(req, setup, link.server);
    const call = (tool, args) => connection.call(tool, args, AbortSignal.timeout(CALL_TIMEOUT_MS));
    if (member && !(await memberSees(req.user.id, link, connection.tools, call))) {
      return { state: 'no_access' };
    }
    return { state: 'ok', connection, call };
  }

  async function githubLink(context, link) {
    if (!deps.githubAvailable()) {
      return { state: 'no_access' };
    }
    const { status, body } = await deps.githubCall(
      context.req.user,
      'GET',
      `/v1/github/tracker?id=${encodeURIComponent(link.id)}`,
    );
    if (status === 200) {
      return { state: 'ok' };
    }
    if (body?.code === 'sign_in') {
      return { state: 'needs_sign_in' };
    }
    return { state: status === 404 ? 'no_access' : 'error' };
  }

  async function shown(context, link, member) {
    const { server, kind, id, name, url, site } = link;
    let state;
    let tools;
    if (kind === 'github') {
      ({ state } = await githubLink(context, link));
    } else {
      try {
        const opened = await openMcp(context, link, member);
        state = opened.state;
        if (state === 'ok') {
          const allowed = [];
          for (const tool of opened.connection.tools) {
            if (TOOLS[kind]?.has(tool) && !(await opened.connection.denied(tool, {}))) {
              allowed.push(tool);
            }
          }
          tools = allowed;
        }
      } catch (error) {
        state = error?.state === 'needs_sign_in' ? 'needs_sign_in' : 'error';
      }
    }
    /* A member is told a link's name only once their own connector has answered for it. */
    if (member && state !== 'ok') {
      return { server, kind, id, state };
    }
    return {
      server,
      kind,
      id,
      name,
      ...(url ? { url } : {}),
      ...(site ? { site } : {}),
      state,
      ...(tools ? { tools } : {}),
    };
  }

  async function call(context, link, member, { tool, args, project, plan }) {
    if (link.kind === 'github') {
      const { status, body } = await deps.githubCall(
        context.req.user,
        'POST',
        '/v1/github/tracker-call',
        {
          id: link.id,
          project,
          tool,
          args,
        },
      );
      if (status === 200) {
        return { status: 200, body: { data: body } };
      }
      if (body?.code === 'sign_in') {
        return refusal(409, 'needs_sign_in', 'Sign in to GitHub again.');
      }
      if (body?.code === 'rate_limited') {
        return refusal(429, 'rate_limited', body.message, { resetAt: body.resetAt });
      }
      if (status === 404) {
        return refusal(404, 'no_access', 'GitHub does not show that to this person.');
      }
      if (status === 403) {
        return refusal(403, 'denied', body?.message ?? 'GitHub refused.');
      }
      if (status === 422) {
        return { status: 200, body: { toolError: body?.message ?? 'GitHub refused.' } };
      }
      return refusal(502, 'error', body?.message ?? 'GitHub did not answer.');
    }
    if (!TOOLS[link.kind]?.has(tool)) {
      return refusal(400, 'denied', `a plan does not use ${tool}`);
    }
    try {
      const opened = await openMcp(context, link, member);
      if (opened.state !== 'ok') {
        return refusal(404, opened.state, 'Your connector does not reach that project.');
      }
      if (!opened.connection.tools.has(tool)) {
        return refusal(400, 'error', `the connector has no tool ${tool}`);
      }
      const why = await refused({
        userId: context.req.user.id,
        link,
        tool,
        args,
        plan,
        call: opened.call,
      });
      if (why) {
        return refusal(403, 'denied', why);
      }
      return answerOf(await opened.call(tool, args));
    } catch (error) {
      return failureOf(error);
    }
  }

  async function page(context, { project, action, path, content, base }) {
    const service = deps.projectsService();
    if (!service) {
      return refusal(404, 'no_pages', 'This installation keeps no project pages.');
    }
    const identity = deps.identityHeaders(context.req.user, { aud: 'projects' });
    if (Object.keys(identity).length === 0) {
      return refusal(403, 'no_access', 'This person cannot be identified.');
    }
    const at = `${service.url}/v1/projects/${project}/page`;
    const response = await send(action === 'read' ? `${at}?path=${encodeURIComponent(path)}` : at, {
      method: { read: 'GET', write: 'PUT', delete: 'DELETE' }[action],
      headers: {
        authorization: `Bearer ${service.token}`,
        ...identity,
        ...(action === 'read' ? {} : { 'content-type': 'application/json' }),
      },
      ...(action === 'read'
        ? {}
        : { body: JSON.stringify(action === 'write' ? { path, content, base } : { path, base }) }),
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok) {
      return {
        status: 200,
        body: {
          page:
            action === 'read'
              ? { version: body.version, text: body.text }
              : { version: body.files?.[0]?.version ?? null },
        },
      };
    }
    if (action === 'read' && response.status === 404) {
      return { status: 200, body: { page: null } };
    }
    if (response.status === 409) {
      return { status: 200, body: { page: { conflict: true } } };
    }
    const state = response.status === 403 || response.status === 404 ? 'no_access' : 'error';
    return refusal(response.status, state, body.error ?? 'The page could not be written.');
  }

  return async function handle(request) {
    const { op, userId, email, project } = request;
    const user = await deps.getUser(userId);
    if (!user || user.accessEndedAt || deps.isGuest(user) || lower(user.email) !== lower(email)) {
      return refusal(404, 'no_access', 'That person has no access here.');
    }
    const record = await deps.getProject(userId, project);
    const reached = record ? await deps.contextOf({ id: userId }) : null;
    if (!reached) {
      return refusal(404, 'no_access', 'The project is not yours to read.');
    }
    const context = { ...reached, off: await deps.offForVoice(user, request.voice) };
    if (op === 'page') {
      return page(context, request);
    }
    const member = record.access != null;
    /* A member's copy of the record holds no link. */
    const links = (member ? await deps.getLinks(userId, project) : record.trackerLinks) ?? [];
    if (op === 'links') {
      return {
        status: 200,
        body: { links: await Promise.all(links.map((link) => shown(context, link, member))) },
      };
    }
    const link = links.find((each) => each.server === request.server && each.id === request.id);
    if (!link) {
      return refusal(404, 'no_access', 'The project links no such tracker.');
    }
    return call(context, link, member, request);
  };
}

module.exports = { createPlanTracker, parseRequest, TOOLS };
