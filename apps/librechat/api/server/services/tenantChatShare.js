/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Chats shared with colleagues").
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
 */
const { AccessRoleIds, PrincipalType, ResourceType } = require('librechat-data-provider');
const { tenantActive, canShareChats, sharableRoleNames, adminRoleName } = require('./tenantAccess');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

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
      name,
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
    const ended =
      ids.length === 0
        ? []
        : await findUsers({ _id: { $in: ids }, accessEndedAt: { $ne: null } }, '_id');
    const endedIds = new Set(ended.map((user) => String(user._id)));
    return [...found.filter((p) => !endedIds.has(String(p.id))), ...roles];
  };
}

/**
 * Express middleware for `PUT /api/permissions/:resourceType/:resourceId`: for a shared link, the asker holds `sharing` and every principal
 * they grant is an account or a head role of this installation with the viewer's access, and there is no public grant. Any other resource passes.
 */
function guardSharedLinkAccess(req, res, next) {
  if (req.params.resourceType !== ResourceType.SHARED_LINK || !tenantActive()) {
    return next();
  }
  if (!canShareChats(req.user)) {
    return res.status(403).json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'sharing' });
  }
  const refuse = (message) =>
    res.status(400).json({ error: 'Bad Request', code: 'OUTSIDE_ROSTER', message });
  if (req.body?.public === true || req.body?.publicAccessRoleId) {
    return refuse('A shared chat is never public');
  }
  const updated = Array.isArray(req.body?.updated) ? req.body.updated : [];
  const roles = sharableRoleNames();
  for (const principal of updated) {
    const viewer = principal?.accessRoleId === AccessRoleIds.SHARED_LINK_VIEWER;
    const person =
      principal?.type === PrincipalType.USER &&
      typeof principal.id === 'string' &&
      OBJECT_ID.test(principal.id);
    const role =
      principal?.type === PrincipalType.ROLE &&
      typeof principal.id === 'string' &&
      roles.has(principal.id);
    if (!viewer || !(person || role)) {
      return refuse('A chat is shared read only with a person or a role of this installation');
    }
  }
  return next();
}

module.exports = { rosterSearch, guardSharedLinkAccess };
