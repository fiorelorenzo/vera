/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * A guest is an account from outside the installation (docs/multi-user.md, "Guests"): its head role is the built-in `GUEST`, whose every
 * permission is off. The one question every tenant file asks about it lives here, so no place re-spells the role name.
 */
const { SystemRoles } = require('librechat-data-provider');

/**
 * Whether `user` (the verified session's user) is a guest.
 * @param {{ role?: unknown } | null | undefined} user
 */
const isGuest = (user) => user?.role === SystemRoles.GUEST;

module.exports = { isGuest };
