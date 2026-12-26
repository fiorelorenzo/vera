/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code-access.md.
 *
 * The head's calls to the Settings service about GitHub: a person's sign-in to the installation's App, what a project links and the
 * work of a GitHub tracker link. The head holds no GitHub token: it sends the signed identity of the session and shows the answer.
 */
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { settingsUpstream } = require('~/server/services/tenantSignInTest');

const AUDIENCE = 'settings';
const TIMEOUT_MS = 30_000;

/** Whether this installation has a Settings service to ask. */
const githubAvailable = () => settingsUpstream() != null;

/**
 * One call, as `{ status, body }`. `user` is the signed-in session's, or null for GitHub's redirects, which the service ties to a
 * browser by the binding they carry. A service that is not there, or a session it cannot identify, answers as a status of its own.
 */
async function githubCall(user, method, path, body) {
  const upstream = settingsUpstream();
  if (upstream == null) {
    return { status: 404, body: { code: 'not_found' } };
  }
  const identity = user ? identityHeaders(user, { aud: AUDIENCE }) : {};
  if (user && Object.keys(identity).length === 0) {
    return { status: 404, body: { code: 'not_found' } };
  }
  try {
    const response = await fetch(`${upstream.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${upstream.key}`,
        ...identity,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: response.status, body: await response.json() };
  } catch {
    return { status: 502, body: { code: 'unavailable' } };
  }
}

module.exports = { githubAvailable, githubCall };
