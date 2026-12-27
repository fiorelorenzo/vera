/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The api's half of the project pages: asks the projects service for the block a project chat carries, as the signed-in person
 * through the voice of the agent, under the service's bearer (`PROJECTS_API_KEY`). The caller (`@librechat/api`, `projects/pages.ts`)
 * treats a failure as no pages.
 */
const { logger } = require('@librechat/data-schemas');
const { setProjectPagesProvider } = require('@librechat/api');
const { identityHeaders, voiceOfAgent } = require('./tenantIdentity');
const { registerProjectPageApproval } = require('./projectPageApproval');

const TIMEOUT_MS = 5000;

/** The service's address and bearer, or null where the installation has no projects service. */
function projectsService(env = process.env) {
  const url = (env.TENANT_PROJECTS_URL ?? '').trim().replace(/\/+$/, '');
  const token = (env.PROJECTS_API_KEY ?? '').trim();
  return url !== '' && token !== '' ? { url, token } : null;
}

async function fetchProjectPages({ projectId, user, agentId, tools }) {
  const service = projectsService();
  const identity = identityHeaders(user, { aud: 'projects', voice: voiceOfAgent(agentId) });
  if (!service || Object.keys(identity).length === 0) {
    return '';
  }
  const response = await fetch(
    `${service.url}/v1/projects/${encodeURIComponent(projectId)}/context${tools ? '?tools=1' : ''}`,
    {
      headers: { authorization: `Bearer ${service.token}`, ...identity },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  /** A project outside the voice's reach is not found: its chat carries no pages. */
  if (response.status === 404) {
    return '';
  }
  if (!response.ok) {
    throw new Error(`the projects service answered ${response.status}`);
  }
  const { block } = await response.json();
  return typeof block === 'string' ? block : '';
}

/** Tells the service a project was deleted, so its pages go now; one that does not hear it looks again when it starts. */
async function forgetProjectPages(user, projectId) {
  const service = projectsService();
  if (!service) {
    return;
  }
  try {
    const response = await fetch(
      `${service.url}/v1/projects/${encodeURIComponent(projectId)}/gone`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${service.token}`,
          ...identityHeaders(user, { aud: 'projects' }),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`the projects service answered ${response.status}`);
    }
  } catch (error) {
    logger.warn(`[projects] the pages of a deleted project were not removed yet: ${error.message}`);
  }
}

/** Registers the provider with `@librechat/api`, only where the service exists. */
function registerProjectPages() {
  if (projectsService()) {
    setProjectPagesProvider(fetchProjectPages);
    registerProjectPageApproval();
  }
}

module.exports = {
  projectsService,
  fetchProjectPages,
  forgetProjectPages,
  registerProjectPages,
};
