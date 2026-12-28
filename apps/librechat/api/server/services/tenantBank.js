/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Whose memory bank the signed-in person reads. Same rule as `src/tenant/memory-bank.mjs` `bankFor`
 * (a spec cross-checks the two): on a memory server declared `scope: user` the owner keeps the bare `<identity>`
 * and anyone else gets `<identity>-<user id>`; the id must be `[a-z0-9-]{1,64}` once lowercased, else it is refused
 * (a throw), never put into a URL. The rendered URL carries `{{VERA_USER_BANK}}` where the bank goes; the
 * user comes from the verified session (`req.user`), never from a query or a body.
 *
 * `access` is the head's `TENANT_ACCESS` (`access-export.mjs`): `{ owner, ownerUserId, memoryServer }`.
 */
const { personOf } = require('~/server/services/tenantIdentity');
const { isGuest, isOutsider } = require('~/server/services/guestRole');

const BANK_PLACEHOLDER = '{{VERA_USER_BANK}}';
const USER_KEY = /^[a-z0-9-]{1,64}$/;

/** The parsed `TENANT_ACCESS` of this head, or null. */
function accessFromEnv() {
  try {
    const parsed = JSON.parse(process.env.TENANT_ACCESS ?? '');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Whether `user` is the installation's owner: the owner's email, or the owner's head user id. */
function isOwner(access, user) {
  const person = personOf(user);
  if (!person) {
    return false;
  }
  const owner = String(access?.owner ?? '')
    .trim()
    .toLowerCase();
  return (
    (owner !== '' && person.email.toLowerCase() === owner) ||
    (Boolean(access?.ownerUserId) && person.uid === access.ownerUserId)
  );
}

/**
 * The bank `user` reads: somebody who is only in a team has one of their own, `<identity>-<user id>`, and a guest none. Throws when
 * there is no memory server or an id is not safe in a bank name.
 * @param {object} access `TENANT_ACCESS`
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user
 */
function bankFor(access, user) {
  const server = access?.memoryServer;
  if (!server?.identity) {
    throw new Error('memory bank: this tenant has no memory server');
  }
  if (isGuest(user)) {
    throw new Error('memory bank: a guest has none');
  }
  if (isOwner(access, user)) {
    return server.identity;
  }
  const key = String(user?.id ?? user?._id ?? '').toLowerCase();
  if (!USER_KEY.test(key)) {
    throw new Error('memory bank: a user id is lowercase letters, digits and hyphens');
  }
  return `${server.identity}-${key}`;
}

/**
 * The verified session user's key (`userKeyOf` in `src/tenant/memory-bank.mjs`): the lowercased id when it is
 * `[a-z0-9-]{1,64}`, else null (never put into a header or a URL); a guest has none.
 */
function userKeyOf(user) {
  if (isOutsider(user)) {
    return null;
  }
  const key = String(user?.id ?? user?._id ?? '').toLowerCase();
  return USER_KEY.test(key) ? key : null;
}

/** `url` with the placeholder replaced by `user`'s bank; a URL without one is returned as is. */
function fillBank(url, user, access = accessFromEnv()) {
  return String(url).includes(BANK_PLACEHOLDER)
    ? String(url).split(BANK_PLACEHOLDER).join(bankFor(access, user))
    : String(url);
}

module.exports = { BANK_PLACEHOLDER, userKeyOf, bankFor, fillBank, accessFromEnv, isOwner };
