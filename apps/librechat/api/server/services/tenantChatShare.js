/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Chats shared with colleagues").
 *
 * Who a chat may be shared with. A shared link is read only and reaches the people and roles of this installation: its own accounts and the
 * head roles `sync-roles` keeps, never a group, a directory such as Entra, a link anyone can open, or (later) a guest. Two places enforce it, because
 * the head's own routes would otherwise offer more than the product decided:
 *
 *   1. the people picker (`GET /api/permissions/search-principals`) is narrowed to accounts that still have access and to the roles of the
 *      tenant file, found by the names the file gives them (`rosterSearch`);
 *   2. the write of a shared link's access list (`PUT /api/permissions/shared_link/:id`) refuses anything else, whoever sends it
 *      (`guardSharedLinkAccess`), together with the `sharing` capability of the person asking.
 *
 * With the tenant layer inactive (plain upstream) both are the identity.
 *
 * A project is shared by the same rules, to read or edit ("Shared projects" there): the grant is checked here, who may make it in
 * `routes/accessPermissions.js`. Never public, never a guest.
 */
const { installationWork } = require('@librechat/data-schemas');
const { AccessRoleIds, PrincipalType, ResourceType } = require('librechat-data-provider');
const {
  tenantActive,
  canShareChats,
  canSharePublicly,
  publicLinksAllowed,
  sharableRoleNames,
  adminRoleName,
  isListedAddress,
} = require('./tenantAccess');
const { isAccessEnded } = require('./accessEnded');
const { isPerson } = require('./guestRole');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** The local part of the sync account's address (`syncAccountEmail`, `src/install/oidc-accounts.mjs`): `vera-sync@<domain>`, a local ADMIN no person signs in as. */
const SYNC_ACCOUNT = 'vera-sync';

/**
 * Whether an account may be shared with: a person of the roster (the owner, or a member of a declared role, by address, the rule of the company
 * sign-in's roster, `isListedAddress`) whose access has not ended and who is not the sync account. An account listed in no role is not a person
 * the file names, even under `auth.joinPolicy: domain`: everyone in no role is reached through the built-in member role (`USER`), not one by one.
 * @param {{ email?: string, accessEndedAt?: unknown } | null | undefined} account
 */
function isSharablePerson(account) {
  const email = typeof account?.email === 'string' ? account.email.trim().toLowerCase() : '';
  return (
    email !== '' &&
    email.split('@')[0] !== SYNC_ACCOUNT &&
    !isAccessEnded(account) &&
    !isPerson(account) &&
    isListedAddress(email)
  );
}

/** What a person may type to find the built-in member role, which the tenant file does not name and the client words as "everyone else". */
const MEMBER_ALIASES = [
  'user',
  'member',
  'everyone',
  'others',
  'default',
  'tutti',
  'altri',
  'membri',
];

/**
 * The roles a chat may be shared with that match `query`, as search results: the built-in member role (`USER`), the administrators (`ADMIN`, found by
 * the name the tenant file gives their role) and every declared role, each by its head name, which is the id of the grant.
 */
function roleResults(query, limit) {
  const wanted = query.toLowerCase();
  const admin = adminRoleName();
  const matches = (name) => {
    if (name === 'USER') {
      return MEMBER_ALIASES.some((alias) => alias.includes(wanted) || wanted.includes(alias));
    }
    return (
      name.toLowerCase().includes(wanted) ||
      (name === 'ADMIN' && admin != null && admin.toLowerCase().includes(wanted))
    );
  };
  return [...sharableRoleNames()]
    .filter(matches)
    .slice(0, limit)
    .map((name) => ({
      type: PrincipalType.ROLE,
      id: name,
      // The id stays the head's name, which is what a grant is made on; the name is what the file calls the role.
      name: name === 'ADMIN' ? (admin ?? name) : name,
      source: 'local',
      idOnTheSource: name,
      isAdmin: name === 'ADMIN',
    }));
}

/**
 * `search` (`db.searchPrincipals`) limited to what a chat may be shared with: accounts whose access has not ended and the roles of the tenant file,
 * found by the names a person reads, and nothing of the groups. `findUsers` is `db.findUsers`.
 * @param {(query: string, limit: number, types: string[]) => Promise<Array<{ type: string, id?: string | null, name?: string }>>} search
 * @param {{ findUsers: (filter: object, fields: string) => Promise<Array<{ _id: unknown }>> }} deps
 */
function rosterSearch(search, { findUsers }) {
  return async (query, limit, types) => {
    if (!tenantActive()) {
      return search(query, limit, types);
    }
    const asked = types ?? [];
    const roles = asked.includes(PrincipalType.ROLE) ? roleResults(query.trim(), limit) : [];
    if (!asked.includes(PrincipalType.USER)) {
      return roles;
    }
    const found = await search(query, limit, [PrincipalType.USER]);
    const ids = found.filter((p) => p.id).map((p) => p.id);
    const accounts =
      ids.length === 0
        ? []
        : await installationWork('directory', () =>
            findUsers({ _id: { $in: ids } }, 'email role accessEndedAt guestExpiresAt'),
          );
    const sharable = new Set(accounts.filter(isSharablePerson).map((user) => String(user._id)));
    const people = found
      .filter((p) => sharable.has(String(p.id)))
      .map(({ type, id, name, email }) => ({
        type,
        id,
        name,
        email,
        source: 'local',
        idOnTheSource: id,
      }));
    return [...people, ...roles];
  };
}

/**
 * A write of a project's grants that only takes access away. Its owner may always do that, without the `sharing` grant: a person who
 * lost it must still be able to stop what they shared.
 */
function isProjectRevocation(req) {
  return (
    req.params.resourceType === ResourceType.PROJECT &&
    !req.body?.public &&
    !req.body?.publicAccessRoleId &&
    !(Array.isArray(req.body?.updated) && req.body.updated.length > 0)
  );
}

/**
 * The express middleware for `PUT /api/permissions/:resourceType/:resourceId`: for a shared link, the asker holds `sharing` and every principal
 * they grant is a person of the roster whose access has not ended (never the sync account), or a head role of the tenant file, with the viewer's access; a public
 * grant takes `canSharePublicly`, read only. Any other resource passes. `findUsers` is `db.findUsers`.
 * A public grant also takes a link that still has an end ahead of it: the installation's lifetime is a cap on it.
 * @param {{ findUsers: (filter: object, fields: string) => Promise<Array<{ _id: unknown }>>, findLink: (id: string) => Promise<{ expiredAt?: unknown, closesAt?: unknown } | null>, claimGuests?: (args: { inviter: object, ids: string[], kind: string }) => Promise<boolean> }} deps
 *   `claimGuests` says whether every id is one of the asker's own active guests (`tenantGuests.js`): the one other kind of person a chat is shared with.
 */
function createGuardSharedLinkAccess({ findUsers, findLink, claimGuests = async () => false }) {
  return async function guardSharedLinkAccess(req, res, next) {
    const project = req.params.resourceType === ResourceType.PROJECT;
    if ((!project && req.params.resourceType !== ResourceType.SHARED_LINK) || !tenantActive()) {
      return next();
    }
    if (!isProjectRevocation(req) && !canShareChats(req.user)) {
      return res.status(403).json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'sharing' });
    }
    const refuse = (message) =>
      res.status(400).json({ error: 'Bad Request', code: 'OUTSIDE_ROSTER', message });
    if (req.body?.public === true || req.body?.publicAccessRoleId) {
      if (project) {
        return refuse('A project is never public');
      }
      if (!publicLinksAllowed()) {
        return res.status(403).json({ code: 'PUBLIC_LINKS_OFF' });
      }
      if (!canSharePublicly(req.user)) {
        return res
          .status(403)
          .json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'sharing.public' });
      }
      if (req.body.publicAccessRoleId !== AccessRoleIds.SHARED_LINK_VIEWER) {
        return refuse('A public link is read only');
      }
      const link = await findLink(req.params.resourceId);
      const end = link?.closesAt ?? link?.expiredAt;
      if (!(new Date(end ?? 0).getTime() > Date.now())) {
        return res.status(400).json({ error: 'Bad Request', code: 'NO_EXPIRY' });
      }
    }
    const updated = Array.isArray(req.body?.updated) ? req.body.updated : [];
    const roles = sharableRoleNames();
    for (const principal of updated) {
      /* A grant to a team is judged, and written, by its one writer (`tenantTeamShares.js`). */
      if (principal?.type === PrincipalType.TEAM) {
        continue;
      }
      const viewer = project
        ? principal?.accessRoleId === AccessRoleIds.PROJECT_VIEWER ||
          principal?.accessRoleId === AccessRoleIds.PROJECT_EDITOR
        : principal?.accessRoleId === AccessRoleIds.SHARED_LINK_VIEWER;
      const person =
        principal?.type === PrincipalType.USER &&
        typeof principal.id === 'string' &&
        OBJECT_ID.test(principal.id);
      const role =
        principal?.type === PrincipalType.ROLE &&
        typeof principal.id === 'string' &&
        roles.has(principal.id);
      if (!viewer || !(person || role)) {
        return refuse(
          project
            ? 'A project is shared to read or edit with a person or a role of this installation'
            : 'A chat is shared read only with a person or a role of this installation',
        );
      }
    }
    const ids = [...new Set(updated.filter((p) => p.type === PrincipalType.USER).map((p) => p.id))];
    if (ids.length > 0) {
      try {
        const accounts = await installationWork('directory', () =>
          findUsers({ _id: { $in: ids } }, 'email role accessEndedAt guestExpiresAt'),
        );
        const sharable = new Set(accounts.filter(isSharablePerson).map((user) => String(user._id)));
        const others = ids.filter((id) => !sharable.has(String(id)));
        if (
          others.length > 0 &&
          (project || !(await claimGuests({ inviter: req.user, ids: others, kind: 'chats' })))
        ) {
          return refuse(
            'A chat is shared only with a person the tenant file lists whose access has not ended, or with a guest of your own',
          );
        }
      } catch (error) {
        // Fails closed: a grant is not made while the check cannot be.
        return res
          .status(500)
          .json({ error: 'Failed to validate the people', message: error.message });
      }
    }
    return next();
  };
}

const guardSharedLinkAccess = createGuardSharedLinkAccess({
  findUsers: (...args) => require('~/models').findUsers(...args),
  findLink: (id) => require('~/models').findSharedLinkById(id),
  claimGuests: (args) => require('./tenantGuests').defaultGuests().claimForShare(args),
});

/**
 * Whether the owner of a shared link may still have it served: their access has not ended and their role still holds `sharing`. Asked at every
 * view, so a link outlives neither of them (a person whose access ends also has their links deleted, `tenantEndAccess.js`; a person moved to a role
 * without the grant keeps theirs stored and has them served again when the grant comes back). Without the tenant layer every link is served.
 * @param {string | undefined} ownerId
 * @param {{ findOwner: (id: string) => Promise<{ email?: string, accessEndedAt?: unknown } | null> }} deps
 */
async function isOwnerServing(ownerId, { findOwner }) {
  if (!tenantActive()) {
    return true;
  }
  const owner = ownerId ? await findOwner(ownerId) : null;
  return owner != null && !isAccessEnded(owner) && canShareChats(owner);
}

/**
 * Whether a public grant on a link of this owner still counts, asked at every view: the installation's switch is on and the owner may
 * still share publicly (`canSharePublicly`). Without the tenant layer the head's own rules decide alone.
 * @param {string | undefined} ownerId
 * @param {{ findOwner: (id: string) => Promise<{ email?: string } | null> }} deps
 */
async function honoursPublicGrant(ownerId, { findOwner }) {
  if (!tenantActive()) {
    return true;
  }
  if (!publicLinksAllowed() || !ownerId) {
    return false;
  }
  const owner = await findOwner(ownerId);
  return owner != null && canSharePublicly(owner);
}

module.exports = {
  honoursPublicGrant,
  rosterSearch,
  guardSharedLinkAccess,
  createGuardSharedLinkAccess,
  isProjectRevocation,
  isOwnerServing,
};
