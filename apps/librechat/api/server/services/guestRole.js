/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The two head roles of an account that is not of the installation, whose every permission is off (docs/administer/multi-user.md):
 * `GUEST`, from outside and reading what was shared with it, and `PERSON`, a person with an account of their own who is in no role of
 * the installation. The questions every tenant file asks about them live here, so no place re-spells a role name. The names are
 * `SystemRoles` of `librechat-data-provider` (a spec holds them equal); they are written out here because many specs replace that
 * package with a partial mock, and a check this basic must not depend on what a mock of an enum forgot.
 */
const GUEST_ROLE = 'GUEST';
const PERSON_ROLE = 'PERSON';

/**
 * Whether `user` (the verified session's user) is a guest.
 * @param {{ role?: unknown } | null | undefined} user
 */
const isGuest = (user) => user?.role === GUEST_ROLE;

/**
 * Whether `user` is a person account: theirs, and nothing of the installation's.
 * @param {{ role?: unknown } | null | undefined} user
 */
const isPerson = (user) => user?.role === PERSON_ROLE;

/**
 * Whether the installation gives `user` nothing of its own, because they are a guest or a person account: no grant, no voice,
 * connector, model or memory bank, and no signed identity towards its services.
 * @param {{ role?: unknown } | null | undefined} user
 */
const isOutsider = (user) => isGuest(user) || isPerson(user);

module.exports = { GUEST_ROLE, PERSON_ROLE, isGuest, isPerson, isOutsider };
