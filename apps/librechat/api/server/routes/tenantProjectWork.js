/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/projects.md, "Open work".
 *
 * The tracker projects a Vera project links, and their open work: read with the connector's own tools AS THE SIGNED-IN PERSON, on
 * every request, and never stored. What a person sees is what their own connector answers; one whose role does not reach a link's
 * connector, or who has not signed in to it, is told so for that link. A link is part of the project's record, so only a person
 * changes it. Behind `requireJwtAuth`; answers 404 where the installation keeps no project pages.
 *
 * GitHub issues and Projects boards are no connector's: the Settings service reads them with the person's own sign-in to the
 * installation's GitHub App (docs/servers/code-access.md), under the server name `github`.
 */
const express = require('express');
const {
  trackerKind,
  findJiraProject,
  readTrackerWork,
  listLinearProjects,
  MAX_TRACKER_LINKS,
} = require('@librechat/api');
const { logger, getTenantId } = require('@librechat/data-schemas');
const { Constants } = require('librechat-data-provider');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const { projectsService } = require('~/server/services/projectPages');
const { canReachConnector } = require('~/server/services/tenantAccess');
const { githubAvailable, githubCall } = require('~/server/services/tenantGithubCalls');
const { approvalOf, connect, invokeTool } = require('~/server/services/tenantMcpCall');
const { getMCPSetupData } = require('~/server/services/MCP');
const { getMCPManager } = require('~/config');
const db = require('~/models');

const router = express.Router();

const PROJECT_ID = /^[0-9a-f]{24}$/;
const SERVER_NAME = /^[A-Za-z0-9 ._-]{1,100}$/;
const LINK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIMEOUT_MS = 20_000;
/** The server and kind of a GitHub tracker link. */
const GITHUB = 'github';

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (projectsService() == null) {
    return res.status(404).json({ error: 'not found' });
  }
  return next();
});
router.use(requireJwtAuth, configMiddleware, express.json({ limit: '8kb' }));

/** The tracker connectors this person reaches: `{ setup, trackers: Map<server, { kind, title }> }`. */
async function trackersOf(req) {
  const setup = await getMCPSetupData(req.user.id, {
    role: req.user.role,
    tenantId: getTenantId(),
    appConfig: req.config,
  });
  const trackers = new Map();
  for (const [server, config] of Object.entries(setup.mcpConfig ?? {})) {
    const kind = trackerKind(config?.url);
    if (kind && canReachConnector(req.user, server)) {
      trackers.set(server, { kind, title: config.title || server });
    }
  }
  return { setup, trackers };
}

/**
 * The person's own connection to a tracker: the names of its tools and a `call` of one of its reads. A read an administrator denied
 * is not made. Throws `{ state }` when the person cannot be connected.
 */
async function connectionOf(req, setup, server) {
  const known = await getMCPManager().getServerToolFunctions(req.user.id, server);
  /** The cached functions are named `<tool>_mcp_<server>`, the server's name normalised. */
  let names = Object.keys(known ?? {}).map((name) => name.split(Constants.mcp_delimiter)[0]);
  if (names.length === 0) {
    const connection = await connect({ req, server, setup });
    if (connection.state !== 'connected') {
      throw Object.assign(new Error(connection.reason), { state: connection.state });
    }
    names = connection.tools.map((tool) => tool.name);
  }
  const decide = approvalOf(req.config?.endpoints?.agents?.toolApproval, server);
  const config = setup.mcpConfig[server];
  const call = async (tool, args) => {
    if ((await decide(tool, args)) === 'deny') {
      throw new Error(`${tool} is not allowed on ${server}`);
    }
    return invokeTool({
      req: { user: req.user, config: req.config },
      server,
      config,
      tool,
      args,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  };
  return { tools: new Set(names), call };
}

const failure = (error) => (error?.state === 'needs_sign_in' ? 'needs_sign_in' : 'error');

/** A GitHub link's open work, as the person's own sign-in answers it: what it does not show them is told like a connector's. */
async function githubWorkOf(req, link, shown, unread) {
  const { status, body } = await githubCall(
    req.user,
    'GET',
    `/v1/github/work?id=${encodeURIComponent(link.id)}`,
  );
  if (status !== 200) {
    return { ...unread, state: 'error' };
  }
  if (body.state !== 'ok') {
    return { ...unread, state: body.state };
  }
  return { ...shown, ...body };
}

/**
 * GitHub issues and boards are offered to a project with code, on an installation with an App people sign in to: a project that
 * links no repository shows nothing new.
 */
async function githubConnector(req, project) {
  if (!githubAvailable() || !project.repositories?.length) {
    return [];
  }
  const { status, body } = await githubCall(req.user, 'GET', '/v1/github');
  return status === 200 && body.app?.signIn
    ? [{ server: GITHUB, kind: GITHUB, title: 'GitHub' }]
    : [];
}

/** What can be linked on GitHub: the issues of each repository and each board, as `{ projects: [{ id, name }] }`. */
async function githubChoices(req, res) {
  const [repositories, boards] = await Promise.all([
    githubCall(req.user, 'GET', '/v1/github/choices'),
    githubCall(req.user, 'GET', '/v1/github/boards'),
  ]);
  if (repositories.status !== 200) {
    return res.status(repositories.status).json(repositories.body);
  }
  res.json({
    projects: [
      ...(boards.status === 200 ? boards.body.boards.map(({ id, name }) => ({ id, name })) : []),
      ...repositories.body.repositories.map((each) => ({
        id: `r${each.repositoryId}`,
        name: each.fullName,
      })),
    ],
  });
}

async function workOf(req, setup, trackers, link, member) {
  const shown = {
    server: link.server,
    kind: link.kind,
    id: link.id,
    name: link.name,
    url: link.url,
  };
  /** A member is told a link's name only once their own connector has answered for it. */
  const unread = member ? { server: link.server, kind: link.kind } : shown;
  if (link.kind === GITHUB) {
    return githubWorkOf(req, link, shown, unread);
  }
  if (trackers.get(link.server)?.kind !== link.kind) {
    return { ...unread, state: 'no_access' };
  }
  try {
    const { tools, call } = await connectionOf(req, setup, link.server);
    /** Linear answers an id of another workspace with an empty list, so a member's connector must list the project itself. */
    if (member && link.kind === 'linear') {
      const known = await listLinearProjects(tools, call);
      if (!known.some((project) => project.id === link.id)) {
        return { ...unread, state: 'no_access' };
      }
    }
    return { ...shown, state: 'ok', ...(await readTrackerWork(link, tools, call)) };
  } catch (error) {
    logger.warn(`[tenant/project-work] reading ${link.server} failed: ${error.message}`);
    return { ...unread, state: failure(error) };
  }
}

/** One change of a project's links at a time: each is made from the list as the one before left it. */
const saving = new Map();
async function changeLinks(req, change) {
  const { projectId } = req.params;
  const save = async () => {
    const { trackerLinks = [] } = (await db.getChatProject(req.user.id, projectId)) ?? {};
    await db.updateChatProject(req.user.id, projectId, { trackerLinks: change(trackerLinks) });
  };
  const run = (saving.get(projectId) ?? Promise.resolve()).then(save, save);
  saving.set(projectId, run);
  try {
    await run;
  } finally {
    if (saving.get(projectId) === run) {
      saving.delete(projectId);
    }
  }
}

/**
 * The project of `:projectId` as this person reaches it, or a 404 already sent. Its links are its owner's alone to change
 * (`own`); whoever it is shared with reads them with their own connectors.
 */
async function projectOf(req, res, { own = false } = {}) {
  const { projectId } = req.params;
  const project = PROJECT_ID.test(projectId)
    ? await db.getChatProject(req.user.id, projectId)
    : null;
  if (!project || (own && project.access)) {
    res.status(404).json({ error: 'not found' });
    return null;
  }
  return project;
}

const handled = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    logger.error(`[tenant/project-work] ${error.message}`);
    res.status(502).json({ error: 'the tracker could not be read', code: failure(error) });
  }
};

router.get(
  '/:projectId',
  handled(async (req, res) => {
    const project = await projectOf(req, res);
    if (!project) {
      return;
    }
    const { setup, trackers } = await trackersOf(req);
    /** A member's copy of the record holds no link: they are read from the owner's, and shown by what the member reaches. */
    const record = project.access
      ? await db.getChatProject(project.user, req.params.projectId)
      : project;
    const links = await Promise.all(
      (record?.trackerLinks ?? []).map((link) =>
        workOf(req, setup, trackers, link, project.access != null),
      ),
    );
    res.json({
      links,
      connectors: project.access
        ? []
        : [
            ...[...trackers].map(([server, { kind, title }]) => ({ server, kind, title })),
            ...(await githubConnector(req, project)),
          ],
    });
  }),
);

/** What can be linked on one Linear connector. */
router.get(
  '/:projectId/choices',
  handled(async (req, res) => {
    if (!(await projectOf(req, res, { own: true }))) {
      return;
    }
    const server = String(req.query.server ?? '');
    if (server === GITHUB) {
      return githubChoices(req, res);
    }
    const { setup, trackers } = await trackersOf(req);
    if (trackers.get(server)?.kind !== 'linear') {
      return res.status(404).json({ error: 'not found' });
    }
    const { tools, call } = await connectionOf(req, setup, server);
    res.json({ projects: await listLinearProjects(tools, call) });
  }),
);

/** Links a tracker project the person's connector can read: its name is taken from the tracker, never from the request. */
router.post(
  '/:projectId/links',
  handled(async (req, res) => {
    const project = await projectOf(req, res, { own: true });
    if (!project) {
      return;
    }
    const { server, id } = req.body ?? {};
    if (!SERVER_NAME.test(server ?? '') || !LINK_ID.test(id ?? '')) {
      return res.status(400).json({ error: 'server and id are needed' });
    }
    const { setup, trackers } = server === GITHUB ? { trackers: new Map() } : await trackersOf(req);
    const kind = server === GITHUB ? GITHUB : trackers.get(server)?.kind;
    if (!kind) {
      return res.status(404).json({ error: 'not found' });
    }
    const links = project.trackerLinks ?? [];
    if (links.length >= MAX_TRACKER_LINKS) {
      return res.status(400).json({ error: 'too many links' });
    }
    let found;
    if (kind === GITHUB) {
      const answer = await githubCall(
        req.user,
        'GET',
        `/v1/github/tracker?id=${encodeURIComponent(id)}`,
      );
      if (answer.status !== 200) {
        return res.status(answer.status).json(answer.body);
      }
      found = answer.body;
    } else {
      const { tools, call } = await connectionOf(req, setup, server);
      found =
        kind === 'jira'
          ? await findJiraProject(id.toUpperCase(), call)
          : (await listLinearProjects(tools, call)).find((candidate) => candidate.id === id);
    }
    if (!found) {
      return res.status(404).json({ error: 'the tracker has no such project', code: 'unknown' });
    }
    await changeLinks(req, (current) => [
      ...current.filter((link) => link.server !== server || link.id !== found.id),
      { server, kind, ...found },
    ]);
    res.json({ linked: found.id });
  }),
);

router.delete(
  '/:projectId/links',
  handled(async (req, res) => {
    const project = await projectOf(req, res, { own: true });
    if (!project) {
      return;
    }
    const { server, id } = req.query;
    await changeLinks(req, (current) =>
      current.filter((link) => link.server !== server || link.id !== id),
    );
    res.json({ unlinked: true });
  }),
);

module.exports = router;
