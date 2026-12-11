/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * What one person may pick, asked of the Settings service at the moment it matters (`GET /v1/accounts/choices`, loopback,
 * `docs/servers/settings.md`): the picker's groups, one per plan account or API key the person may use, each with the models
 * they hold on it. The person is the signed identity of the verified session (`tenantIdentity.js`, audience `settings`); nothing
 * the browser sends names them. Never cached: taking a grant away applies on the next call.
 *
 * Fail closed: no address, no key, no signable identity, a slow or failing service, or an answer that is not a list is `null`,
 * and `null` means nothing may be picked.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const AUDIENCE = 'settings';
const TIMEOUT_MS = 5000;

/**
 * The groups `user` may pick from, as `TModelChoiceGroup[]` (`packages/data-provider/src/config.ts`), or null when they cannot be
 * told.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @returns {Promise<object[] | null>}
 */
async function fetchChoices(user) {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  if (base === '' || key === '') {
    return null;
  }
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return null;
  }
  try {
    const response = await fetch(`${base}/v1/accounts/choices`, {
      headers: { accept: 'application/json', authorization: `Bearer ${key}`, ...identity },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    const answer = await response.json();
    return Array.isArray(answer?.groups) ? answer.groups : null;
  } catch (error) {
    logger.warn(`[tenantChoices] the Settings service could not be asked: ${error.message}`);
    return null;
  }
}

module.exports = { fetchChoices };
