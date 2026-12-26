/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A guest is an account from outside the installation (docs/administer/multi-user.md, "Guests"): its head role is the built-in `GUEST`, whose every
 * permission is off. The one question every tenant file asks about it lives here, so no place re-spells the role name. The name is
 * `SystemRoles.GUEST` of `librechat-data-provider` (a spec holds the two equal); it is written out here because many specs replace that package
 * with a partial mock, and a check this basic must not depend on what a mock of an enum forgot.
 */
const GUEST_ROLE = 'GUEST';

/**
 * Whether `user` (the verified session's user) is a guest.
 * @param {{ role?: unknown } | null | undefined} user
 */
const isGuest = (user) => user?.role === GUEST_ROLE;

module.exports = { GUEST_ROLE, isGuest };
