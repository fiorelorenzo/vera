/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The api's half of the per-person MCP placeholders. `packages/api` resolves a config's
 * `{{VERA_IDENTITY:<aud>}}` and `{{VERA_USER_BANK}}` through the one resolver registered here, so the HMAC
 * and the key stay in `tenantIdentity.js` and the bank name stays in `tenantAccess.js` (`utils/tenantPlaceholders.ts`
 * is the hook, and calls it on every request: the signed identity lives 60 seconds, a connection longer).
 *
 *   `{{VERA_IDENTITY:<aud>}}`  the verified session's user, signed for `<aud>`; empty when there is no key or the
 *                                    session has no usable id and email, so the call goes out unidentified and the host
 *                                    service (which refuses an unidentified call) answers it.
 *   `{{VERA_USER_BANK}}`        the person's own bank; left as it is when it cannot be named, which the runtime URL
 *                                    check refuses ("still contains unresolved MCP placeholders"), so a call never lands in a
 *                                    bank called `{{VERA_USER_BANK}}`.
 *   `{{VERA_USER_KEY}}`         the verified session user's key (lowercase id), the author tag of a group memory
 *                                    (`X-Memory-Tags: by:{{VERA_USER_KEY}}`); left literal when the id is not a safe
 *                                    key, which the memory gate refuses as a tag, so a write is never authored by nobody.
 *
 * For the `workspace` audience the signed value also carries the `voice` the call goes through, mapped from the agent whose
 * tool makes it (`TENANT_VOICE_AGENTS`), so the workspace service can keep each voice to its own folder.
 *
 * The user is the one the caller holds from the verified session, never a tool argument or an MCP `_meta`.
 */
const { setTenantPlaceholderResolver } = require('@librechat/api');
const { fillIdentity } = require('./tenantIdentity');
const { BANK_PLACEHOLDER, bankOf } = require('./tenantAccess');
const { userKeyOf } = require('./tenantBank');

const USER_KEY_PLACEHOLDER = '{{VERA_USER_KEY}}';

/**
 * @param {string} value a config string carrying tenant placeholders
 * @param {{ id?: string, _id?: unknown, email?: string } | undefined} user
 * @param {{ agentId?: string, projectId?: string, machineId?: string, identityTtlSec?: number } | undefined} [context] the agent whose tool makes the call (and the chat's project), when there is one, and how long a call that needs longer than the default minute wants its identity to live
 */
function resolveTenantPlaceholders(value, user, context) {
  let filled = fillIdentity(value, user, {
    agentId: context?.agentId,
    projectId: context?.projectId,
    machineId: context?.machineId,
    ttlSec: context?.identityTtlSec,
  });
  if (filled.includes(USER_KEY_PLACEHOLDER)) {
    const key = userKeyOf(user);
    if (key != null) {
      filled = filled.split(USER_KEY_PLACEHOLDER).join(key);
    }
  }
  if (!filled.includes(BANK_PLACEHOLDER)) {
    return filled;
  }
  const bank = bankOf(user);
  return bank == null ? filled : filled.split(BANK_PLACEHOLDER).join(bank);
}

/** Registers the resolver with `@librechat/api`. */
function registerTenantPlaceholders() {
  setTenantPlaceholderResolver(resolveTenantPlaceholders);
}

module.exports = { resolveTenantPlaceholders, registerTenantPlaceholders };
