/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The api's half of the per-person MCP placeholders (LOR-637, LOR-638). `packages/api` resolves a config's
 * `{{ASSISTANT_IDENTITY:<aud>}}` and `{{ASSISTANT_USER_BANK}}` through the one resolver registered here, so the HMAC
 * and the key stay in `tenantIdentity.js` and the bank name stays in `tenantAccess.js` (`utils/tenantPlaceholders.ts`
 * is the hook, and calls it on every request: the signed identity lives 60 seconds, a connection longer).
 *
 *   `{{ASSISTANT_IDENTITY:<aud>}}`  the verified session's user, signed for `<aud>`; empty when there is no key or the
 *                                    session has no usable id and email, so the call goes out unidentified and the host
 *                                    service (which refuses an unidentified call) answers it.
 *   `{{ASSISTANT_USER_BANK}}`        the person's own bank; left as it is when it cannot be named, which the runtime URL
 *                                    check refuses ("still contains unresolved MCP placeholders"), so a call never lands in a
 *                                    bank called `{{ASSISTANT_USER_BANK}}`.
 *   `{{ASSISTANT_USER_KEY}}`         the verified session user's key (lowercase id), the author tag of a group memory
 *                                    (`X-Memory-Tags: by:{{ASSISTANT_USER_KEY}}`); left literal when the id is not a safe
 *                                    key, which the memory gate refuses as a tag, so a write is never authored by nobody.
 *
 * The user is the one the caller holds from the verified session, never a tool argument or an MCP `_meta`.
 */
const { setTenantPlaceholderResolver } = require('@librechat/api');
const { fillIdentity } = require('./tenantIdentity');
const { BANK_PLACEHOLDER, bankOf } = require('./tenantAccess');
const { userKeyOf } = require('./tenantBank');

const USER_KEY_PLACEHOLDER = '{{ASSISTANT_USER_KEY}}';

/**
 * @param {string} value a config string carrying tenant placeholders
 * @param {{ id?: string, _id?: unknown, email?: string } | undefined} user
 */
function resolveTenantPlaceholders(value, user) {
  let filled = fillIdentity(value, user);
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
