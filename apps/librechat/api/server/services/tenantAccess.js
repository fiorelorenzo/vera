/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Who may do what on an installation, as the head answers it. The host renders
 * `TENANT_ACCESS` (`src/tenant/access-export.mjs`, `accessForHead`) and this file reads it ONCE per value and
 * resolves a person's role by the same rule `src/tenant/capabilities.mjs` (`accessOf`) applies; a spec cross-checks
 * the two on a matrix of people so they cannot drift:
 *
 *   1. the owner (`owner`) and the members of the role marked `admin` are administrators: every capability, voice and
 *      connector;
 *   2. a person holds every declared role (`roles[].members`) that lists them, and `member` too where `member.members` names
 *      them: grants, voices, connectors, sections and models add up, and an account kind is refused only when every one refuses it;
 *   3. everyone else holds `member`.
 * A person's one role on the head is the administrators' one, else the first of the file that lists them (`rosterRoleOf`).
 *
 * Who holds which role is read live (`tenantSettings.js`): the members of each role follow a change with no restart, and the rest
 * of `TENANT_ACCESS` is the start's. With the database as the settings source, a tenant other than the installation's has no
 * `TENANT_ACCESS` of its own and takes its whole view from the database.
 *
 * The person is `req.user` (the verified session), by email, never a name taken from a body, a query or a tool
 * argument. The Settings grants (`settings.*`, `credentials.write`, `users.manage`) are read from `TENANT_ACCESS`, as the host
 * reads them.
 *
 * The tenant layer is active exactly when `TENANT_ACCESS` is set (every rendered tenant sets it, `assistant doctor` checks it):
 * then every person is checked against roles, and a value that cannot be read fails closed, nobody holds anything. With
 * `TENANT_ACCESS` unset the head is plain upstream LibreChat and this file checks no one.
 */

const { isDeepStrictEqual } = require('node:util');
const { isGuest, isOutsider, isPerson } = require('./guestRole');
const { teamConnectorsOf } = require('./teamConnectors');
const { isOwnVoice } = require('./ownVoiceIds');
const settings = require('./tenantSettings');

/** In a `voices` or `connectors` list: every voice, every server. */
const ALL = '*';
/** The closed list of the product's capabilities (`src/tenant/capabilities.mjs`). */
const CAPABILITIES = Object.freeze([
  'settings.read',
  'settings.write',
  'credentials.write',
  'users.manage',
  'browser.use',
  'skills.create',
  'connectors.add_supported',
  'connectors.add_custom',
  'browsers.add',
  'secrets.write',
  'sharing',
  'sharing.guests',
  'sharing.public',
  'outside.connect',
  'desktop.use',
  'accounts.google',
  'accounts.services',
  'accounts.whatsapp',
  'accounts.telegram',
  'accounts.machine',
  'accounts.plan',
  'accounts.github',
  'accounts.key',
  'teams.create',
  'teams.invite',
  'teams.invite.new',
]);
/** What a grant holds besides itself (`IMPLIED` in `src/tenant/capabilities.mjs`). */
const IMPLIED = Object.freeze({
  'settings.write': ['connectors.add_supported', 'connectors.add_custom', 'browsers.add'],
  'browser.use': ['browsers.add'],
  'teams.invite.new': ['teams.invite'],
});
/** `grants` and what they imply, as a set. */
function withImplied(grants) {
  const held = new Set(grants);
  for (const grant of grants) {
    for (const also of IMPLIED[grant] ?? []) {
      held.add(also);
    }
  }
  return held;
}
/** The sections of the rail a role can see (`SECTIONS` in `src/tenant/capabilities.mjs`), in the rail's order. */
const SECTIONS = Object.freeze([
  'agents',
  'skills',
  'schedules',
  'files',
  'connections',
  'artifacts',
  'memory',
  'approvals',
]);

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const listOf = (value) => (Array.isArray(value) && value.length > 0 ? value : [ALL]);
/** A role's `models` list: the model references it names, `[]` (the voice's own model only) when it names none. */
const modelList = (value) =>
  Array.isArray(value) ? value.filter((ref) => typeof ref === 'string') : [];
const allows = (list, id) => list.includes(ALL) || list.includes(id);

/** @type {{ raw: string | undefined, access: object | null }} */
let parsed = { raw: undefined, access: null };

/** The rendered `TENANT_ACCESS` object, parsed once per value, or null when absent or not an object. */
function startAccess() {
  const raw = process.env.TENANT_ACCESS;
  if (parsed.raw === raw) {
    return parsed.access;
  }
  let access = null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const value = JSON.parse(raw);
      access = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      access = null;
    }
  }
  parsed = { raw, access };
  return access;
}

/** What an access says apart from who holds each role (`withoutMembers` in `src/tenant/access-export.mjs`). */
const definitionOf = ({ roles = [], ...rest }) => ({
  ...rest,
  roles: roles.map(({ members: _members, ...role }) => role),
});

/** The start's access with the members of each role as they are now, made once per pair. */
let merged = { base: null, view: null, access: null };

/**
 * Members are taken only from an access that says everything else as this head was started with. With anything else different
 * (a change this head has not been recreated for yet) they would be judged by the old definitions: somebody moved to a new or
 * changed role would fall to the built-in member role. The render keeps the last access of each earlier definition beside the
 * current one (`earlier`), so a head that cannot take the current one keeps the members it last could, across a restart too.
 */
function withLiveMembers(base, view) {
  if (!view || !base) {
    return base;
  }
  if (merged.base !== base || merged.view !== view) {
    const started = definitionOf(base);
    const taken = [view.access, ...(view.earlier ?? [])].find((access) =>
      isDeepStrictEqual(definitionOf(access), started),
    );
    merged = { base, view, access: taken ? { ...base, roles: taken.roles } : base };
  }
  return merged.access;
}

/**
 * The tenant of the request being served. Required when asked: many specs load this file with `librechat-data-provider`
 * partly mocked, which the package needs whole.
 */
const requestTenant = () => require('@librechat/data-schemas').getTenantId();

/**
 * The access of a tenant as it is now, or null when it cannot be read. With the file source there is one tenant, the
 * installation's; with the database source it is `tenantId`, else the request's.
 * @param {string} [tenantId]
 */
function tenantAccess(tenantId) {
  const installation = process.env.VERA_TENANT_ID;
  const tenant = settings.inDatabase()
    ? (tenantId ?? requestTenant() ?? installation)
    : installation;
  if (tenant !== installation) {
    return settings.current(tenant)?.access ?? null;
  }
  return withLiveMembers(startAccess(), settings.current(installation));
}

/** Whether the tenant layer is active: `TENANT_ACCESS` is set (to anything, readable or not). */
const tenantActive = () => {
  const raw = process.env.TENANT_ACCESS;
  return typeof raw === 'string' && raw.trim() !== '';
};

const NOBODY = Object.freeze({
  kind: 'none',
  grants: new Set(),
  voices: [],
  connectors: [],
  sections: [],
  models: [],
  voicePicker: false,
});

/**
 * What a guest holds (`guestRole.js`), whatever the tenant file says: no grant, no voice, no connector, no model, no picker and one
 * section, the artifacts shared with it. The tenant file does not name a guest, so no role of it applies.
 */
const GUEST = Object.freeze({
  kind: 'guest',
  grants: new Set(),
  voices: [],
  connectors: [],
  sections: ['artifacts'],
  models: [],
  voicePicker: false,
});

/** What a person account holds of the installation (`guestRole.js`), whatever the tenant file says: nothing, not one section. */
const PERSON = Object.freeze({ ...GUEST, kind: 'person', grants: new Set(), sections: [] });

/**
 * What `accessOf` answers when the tenant layer is inactive (plain upstream): no Settings grant, the product's own scoping and
 * skill grants, every voice, connector, model, and every section the rail can show.
 */
const PLAIN = Object.freeze({
  kind: 'member',
  grants: new Set(['browser.use', 'skills.create']),
  voices: [ALL],
  connectors: [ALL],
  sections: null,
  models: [ALL],
  voicePicker: true,
});

/** Whether the roster `members` names `email` (normalized). */
const lists = (members, email) =>
  email !== '' &&
  (Array.isArray(members) ? members : []).some((member) => normalizeEmail(member) === email);

/** The declared roles that list `email`, the administrators' first and then in the file's order (`rostersOf` on the host). */
function rostersOf(access, email) {
  const listed = (Array.isArray(access?.roles) ? access.roles : []).filter((role) =>
    lists(role.members, email),
  );
  return [
    ...listed.filter((role) => role.admin === true),
    ...listed.filter((role) => role.admin !== true),
  ];
}

/** The blocks `email` draws from: their declared roles, and `member` when they are in none or it names them. */
function blocksOf(access, email) {
  const declared = rostersOf(access, email);
  const member = declared.length === 0 || lists(access?.member?.members, email);
  return { declared, blocks: member ? [...declared, access?.member ?? {}] : declared };
}

/** What `read` answers for every block, each thing once, in the order met. */
const sumOf = (blocks, read) => [...new Set(blocks.flatMap(read))];

/**
 * What `user` holds by `access`'s rule, the same as `src/tenant/capabilities.mjs` (`accessOf`): the owner and an administrator
 * everything, anyone else the sum of their roles. The voice picker shows when any of them turns it on, an administrator's included.
 */
function roleAccess(access, user) {
  const email = normalizeEmail(user?.email);
  const { declared, blocks } = blocksOf(access, email);
  const voicePicker = blocks.some((block) => block.voicePicker === true);
  if ((email && email === normalizeEmail(access.owner)) || declared[0]?.admin === true) {
    return {
      kind: 'admin',
      grants: new Set(CAPABILITIES),
      voices: [ALL],
      connectors: [ALL],
      sections: null,
      models: [ALL],
      voicePicker,
    };
  }
  return {
    kind: declared.length > 0 ? 'custom' : 'member',
    grants: withImplied(sumOf(blocks, (block) => block.grants ?? [])),
    cannotConnect: (blocks[0].cannotConnect ?? []).filter((kind) =>
      blocks.every((block) => (block.cannotConnect ?? []).includes(kind)),
    ),
    voices: sumOf(blocks, (block) => listOf(block.voices)),
    connectors: sumOf(blocks, (block) => listOf(block.connectors)),
    sections: blocks.every((block) => Array.isArray(block.sections))
      ? sumOf(blocks, (block) => block.sections)
      : null,
    models: sumOf(blocks, (block) => modelList(block.models)),
    voicePicker,
  };
}

/**
 * What a person holds: `{ kind: 'admin' | 'custom' | 'member' | 'none', grants: Set<string>, voices: string[],
 * connectors: string[], sections: string[] | null, models: string[] }`. `voices` and `connectors` are `['*']` for everything;
 * `models` are the model references the person may pick besides their voice's own: `['*']` for everything, `[]`
 * for the voice's own model only;
 * `sections` is `null` for every section (a role that lists none). `none` is the fail-closed answer for an active tenant
 * layer whose `TENANT_ACCESS` cannot be read; with the layer inactive everyone holds the plain upstream answer (`PLAIN`).
 * @param {{ email?: string, tenantId?: string } | null | undefined} user the verified session's user
 */
function accessOf(user) {
  if (isOutsider(user)) {
    return isPerson(user) ? PERSON : GUEST;
  }
  if (!tenantActive()) {
    return PLAIN;
  }
  const access = tenantAccess(user?.tenantId);
  return access ? roleAccess(access, user) : NOBODY;
}

/**
 * Whether one of `whos` (a provider's grants: an email, `role:<name>`, `role:member` for everyone in no declared role) is `user`'s.
 * An administrator spends every key.
 */
function holdsGrant(user, whos) {
  if (accessOf(user).kind === 'admin') {
    return true;
  }
  const email = normalizeEmail(user?.email);
  if (email === '') {
    return false;
  }
  if (whos.includes(email)) {
    return true;
  }
  const access = tenantAccess(user?.tenantId);
  const { declared, blocks } = blocksOf(access, email);
  const holdsMember = blocks.length > declared.length;
  return [...declared.map((role) => role.name), ...(holdsMember ? ['member'] : [])].some((name) =>
    whos.includes(`role:${name}`),
  );
}

/**
 * The kinds of their own account `user` holds no permission to connect (`ACCOUNT_KINDS` in `src/tenant/capabilities.mjs`), as the host resolved them for their
 * role: none for an administrator.
 * @param {{ email?: string } | null | undefined} user the verified session's user
 * @returns {string[]}
 */
const cannotConnect = (user) => accessOf(user).cannotConnect ?? [];

/** Who gives a permission: the installation's owner, who is an administrator. */
const permissionFrom = () => tenantAccess()?.owner ?? null;

/** Whether `user` holds `capability`. An unknown capability name is a bug and throws. */
function can(user, capability) {
  if (!CAPABILITIES.includes(capability)) {
    throw new Error(`unknown capability "${capability}" (known: ${CAPABILITIES.join(', ')})`);
  }
  return accessOf(user).grants.has(capability);
}

/** On the request's person: the own voices loaded for them (`ownAgentDoors.js`). */
const OWN_VOICES = Symbol('ownVoices');

/** Holds `user`, the person of one request, to `voiceIds` as their own voices. */
function holdOwnVoices(user, voiceIds) {
  user[OWN_VOICES] = new Set(voiceIds);
}

/** Whether `voiceId` is one of the own voices loaded for `user`: nothing loaded holds none. */
const holdsOwnVoice = (user, voiceId) => user?.[OWN_VOICES]?.has(voiceId) === true;

/** The voices of the installation in `modelSpecs`: what is read as "every voice" never counts a person's own. */
const installationVoices = (modelSpecs) =>
  (Array.isArray(modelSpecs?.list) ? modelSpecs.list : []).filter(
    (spec) => !isOwnVoice(spec?.name),
  );

/**
 * Whether `user` may talk to the voice `voiceId`: a person's own agent is theirs alone, whatever their role or anyone's
 * lists; a voice with an owner (`voiceOwners`) is that person's alone, the installation's owner and every administrator
 * included; any other voice is held by the roles whose `voices` list it.
 */
function canUseVoice(user, voiceId) {
  if (isOutsider(user)) {
    return false;
  }
  if (isOwnVoice(voiceId)) {
    return holdsOwnVoice(user, String(voiceId));
  }
  if (tenantActive()) {
    const owners = tenantAccess(user?.tenantId)?.voiceOwners ?? {};
    const owner = Object.hasOwn(owners, String(voiceId))
      ? normalizeEmail(owners[String(voiceId)])
      : '';
    if (owner) {
      return owner === normalizeEmail(user?.email);
    }
  }
  return allows(accessOf(user).voices, String(voiceId));
}

/**
 * Whether `user` sees the voice picker: the switch of their role, off unless it says so. Off means no picker, a new chat
 * that starts on the person's start voice (`startVoice`, `tenantVoices.js`) and a refusal for a new chat on another one. With the
 * tenant layer inactive (plain upstream) everyone has it. A spec cross-checks this against `src/tenant/capabilities.mjs`.
 * @param {{ email?: string } | null | undefined} user the verified session's user
 */
function canPickVoice(user) {
  return accessOf(user).voicePicker === true;
}

/**
 * The one server somebody only in a team reaches, their own memory (its bank is filled from their id, `bankOf`); undefined where the
 * installation keeps none. Their role holds no permission, `MCP_SERVERS.USE` included, so the permission check asks this too (`MCP.js`).
 */
const personServer = (user) => tenantAccess(user?.tenantId)?.memoryServer?.name;

/**
 * Whether `user` may reach the server `serverName` (a connector, a browser profile, a service of the installation): a server
 * with an owner (`serverOwners`) is that person's alone, whatever role anyone else holds, an administrator included; one of the
 * installation's own services (`serviceServers`: dispatch, a handoff mount, skills, artifacts...) is reached by what governs it
 * (a capability or a section, `src/tenant/service-servers.mjs`), not by a role's `connectors`; any other shared server is
 * reached by the roles whose `connectors` list it.
 */
function canReachConnector(user, serverName) {
  if (isPerson(user)) {
    const own = personServer(user);
    return own !== undefined && serverName === own;
  }
  if (isGuest(user)) {
    return false;
  }
  if (!tenantActive()) {
    return true;
  }
  const access = tenantAccess(user?.tenantId);
  const owners = access?.serverOwners ?? {};
  const owner = Object.hasOwn(owners, serverName) ? normalizeEmail(owners[serverName]) : '';
  if (owner) {
    return owner === normalizeEmail(user?.email);
  }
  const services = access?.serviceServers ?? {};
  if (Object.hasOwn(services, serverName)) {
    return passesGate(user, services[serverName]);
  }
  if (allows(accessOf(user).connectors, String(serverName))) {
    return true;
  }
  /* What a team of theirs was given, while a team may still be given it (`teamConnectors.js`). */
  return (
    teamConnectorsOf(user).has(serverName) &&
    access?.teams !== undefined &&
    !Object.hasOwn(access.teams.notGivable ?? {}, serverName)
  );
}

/**
 * Whether `serverName` may be offered to this turn. A service marked `attended` (the desktop, `src/tenant/service-servers.mjs`) is
 * for a turn its person wrote: not a scheduled run, not one the installation starts itself (a plan going on, an app's question),
 * not a program's call to the API.
 */
function offeredInTurn(serverName, { req, unattended, agentResourceType }) {
  if (tenantAccess()?.serviceServers?.[serverName]?.attended !== true) {
    return true;
  }
  return !(
    unattended ||
    req?._isScheduledFire === true ||
    req?._isAgentTrigger === true ||
    /* `librechat-data-provider` is read here: many specs load this file with it partly mocked. */
    agentResourceType === require('librechat-data-provider').ResourceType.REMOTE_AGENT
  );
}

/** Whether `serverName` is a service of the installation itself (memory included) and not a connector. */
function isServiceServer(serverName) {
  return Object.hasOwn(tenantAccess()?.serviceServers ?? {}, serverName);
}

/** Whether `serverName` is a Google Workspace server of this installation, by what the tenant file declares of it. */
function isGoogleServer(serverName) {
  return tenantAccess()?.googleServers?.includes(serverName) === true;
}

/** Whether `user` passes the gate of an installation service: the capability and the section it names, if any. */
function passesGate(user, gate) {
  if (typeof gate?.capability === 'string' && !can(user, gate.capability)) {
    return false;
  }
  return typeof gate?.section !== 'string' || canSee(user, gate.section);
}

/**
 * `configs` (a record keyed by server name: the servers a person is shown in the picker and in `/api/mcp/*`) without the
 * ones `user` cannot reach.
 * @template T
 * @param {{ email?: string } | null | undefined} user the verified session's user
 * @param {Record<string, T> | null | undefined} configs
 * @returns {Record<string, T> | null | undefined}
 */
function reachableServers(user, configs) {
  if (!tenantActive() || configs == null) {
    return configs;
  }
  return Object.fromEntries(
    Object.entries(configs).filter(([name]) => canReachConnector(user, name)),
  );
}

/** The capabilities `user` holds, in the list's order. */
const grantsOf = (user) => CAPABILITIES.filter((capability) => can(user, capability));

/** `{ read, write, credentials, users }` booleans for `/api/config`, each only from `can()`. */
function settingsAccess(user) {
  return {
    read: can(user, 'settings.read'),
    write: can(user, 'settings.write'),
    credentials: can(user, 'credentials.write'),
    users: can(user, 'users.manage'),
    /** Backup answers the owner alone: the Settings rail draws it, or not, from the first frame. */
    owner: isOwner(user),
  };
}

/**
 * The sections of the rail `user` sees, in the rail's order: the role's list (every section when it lists none), and never
 * `agents` unless the installation lets people build agents (`access.agents: personal`). Nobody sees any when `TENANT_ACCESS` is set
 * but unreadable. A spec cross-checks this against `src/tenant/capabilities.mjs` (`sectionsOf`).
 * @param {{ email?: string } | null | undefined} user the verified session's user
 * @returns {string[]}
 */
function sectionsOf(user) {
  const listed = new Set(accessOf(user).sections ?? SECTIONS);
  const personal = tenantAccess()?.agents === 'personal';
  return SECTIONS.filter((section) => listed.has(section) && (personal || section !== 'agents'));
}

/** Whether `user` sees `section`. An unknown section name is a bug and throws. */
function canSee(user, section) {
  if (!SECTIONS.includes(section)) {
    throw new Error(`unknown section "${section}" (known: ${SECTIONS.join(', ')})`);
  }
  return sectionsOf(user).includes(section);
}

/**
 * Express middleware for a route that belongs to one section (behind the session auth, so `req.user` is the verified person):
 * refuses (403) a person whose role does not list it, whatever the rail showed. The same 403 for everyone refused, and the
 * name of the section, so a page can say which one.
 * @param {string} section
 */
function requireSection(section) {
  if (!SECTIONS.includes(section)) {
    throw new Error(`unknown section "${section}" (known: ${SECTIONS.join(', ')})`);
  }
  return (req, res, next) => {
    if (canSee(req.user, section)) {
      return next();
    }
    return res.status(403).json({ code: 'SECTION_NOT_GRANTED', section });
  };
}

/**
 * Whether `user` is the installation's owner: the one whose email is `access.owner`, or whose head id is `access.ownerUserId`
 * (`callerOf` in `src/tenant/scope.mjs`).
 */
function isOwner(user) {
  if (isOutsider(user)) {
    return false;
  }
  if (!tenantActive()) {
    return true;
  }
  const access = tenantAccess(user?.tenantId);
  if (access == null) {
    return false;
  }
  const uid = String(user?.id ?? user?._id ?? '');
  const email = normalizeEmail(user?.email);
  return (
    (email !== '' && email === normalizeEmail(access.owner)) ||
    (Boolean(access.ownerUserId) && uid === access.ownerUserId)
  );
}

/**
 * Whether `user` resolves the learned skills (the deployment skills of `DEPLOYMENT_SKILLS_OWNER_DIRS`: procedures written from
 * the owner's conversations): the owner and anyone in an administrator role. Anyone
 * else, a member with the `skills` section included, gets the product's neutral skills only (`docs/develop/skills.md`). Fails closed
 * when `TENANT_ACCESS` is set but unreadable; everyone with it unset.
 */
function canUseLearnedSkills(user) {
  if (!tenantActive()) {
    return true;
  }
  return isOwner(user) || accessOf(user).kind === 'admin';
}

/**
 * Whether `user` may create a personal skill in the head's own skills feature: the `skills.create` capability of their
 * role (off for the built-in member role until a role grants it, on for the owner and the admin role). Fails closed when
 * `TENANT_ACCESS` is set but unreadable; everyone with it unset.
 */
function canCreateSkills(user) {
  return can(user, 'skills.create');
}

/**
 * Whether `user` may share one of their own chats: the `sharing` capability of their role (off for the built-in member role until a
 * role grants it, on for the owner and the admin role). Fails closed when `TENANT_ACCESS` is set but unreadable; with it unset
 * (plain upstream) the head's own role bits decide alone, as upstream does.
 */
function canShareChats(user) {
  return !tenantActive() || can(user, 'sharing');
}

/** Whether the installation lets a link be opened to anyone (`sharing.publicLinks`, rendered as `ALLOW_SHARED_LINKS_PUBLIC`). */
function publicLinksAllowed() {
  return process.env.ALLOW_SHARED_LINKS_PUBLIC === 'true';
}

/** Whether `user` may open a chat of theirs to anyone with the link: the installation's switch, `sharing` and `sharing.public`. */
function canSharePublicly(user) {
  return publicLinksAllowed() && can(user, 'sharing') && can(user, 'sharing.public');
}

/**
 * Whether the head's address is one somebody outside the installation's network cannot reach: a loopback, private or tailnet
 * address, a name with no dot, or one under a name no public DNS serves.
 * @param {string | undefined} url
 */
function isInternalAddress(url) {
  let host;
  try {
    host = new URL(url ?? '').hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  } catch {
    return false;
  }
  if (host.includes(':')) {
    return host === '::1' || /^f[cd]|^fe80/.test(host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return (
    !host.includes('.') ||
    /\.(local|localhost|internal|intranet|lan|home\.arpa|ts\.net)$/.test(host)
  );
}

/**
 * Express middleware for a route that makes or changes a shared link (behind the session auth): 403 for a person whose role does
 * not hold `sharing`, with the capability named. The role's SHARED_LINKS bits are written from the same capability by the role sync,
 * so this is the check that still holds in the window before a sync, or after the head re-seeds its role documents.
 */
function requireSharing(req, res, next) {
  if (canShareChats(req.user)) {
    return next();
  }
  return res.status(403).json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'sharing' });
}

/** How many days a link to a shared chat stays open (`sharing.expiryDays`, rendered as `TENANT_SHARE_EXPIRY_DAYS`): 1 to 365, 30 when unset or unreadable. */
function shareExpiryDays() {
  const days = Number(process.env.TENANT_SHARE_EXPIRY_DAYS);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : 30;
}

/**
 * The head role names a chat may be shared with: the built-in member role (`USER`), the administrators (`ADMIN`) and every role the
 * tenant file declares, nothing the head holds besides (`sync-roles` keeps the head's role documents to exactly these).
 * @returns {Set<string>}
 */
function sharableRoleNames() {
  const names = new Set(['USER', 'ADMIN']);
  const roles = Array.isArray(tenantAccess()?.roles) ? tenantAccess().roles : [];
  for (const role of roles) {
    if (role.admin !== true && typeof role.name === 'string' && role.name !== '') {
      names.add(role.name);
    }
  }
  return names;
}

/**
 * The name the tenant file gives the administrators' role (`roles[].admin: true`), or null when it declares none: what a person reads in the share dialog
 * for the head's `ADMIN` role. The built-in member role (`USER`) has no name in the file and is worded by the client.
 * @returns {string | null}
 */
function adminRoleName() {
  const roles = Array.isArray(tenantAccess()?.roles) ? tenantAccess().roles : [];
  const admin = roles.find(
    (role) => role.admin === true && typeof role.name === 'string' && role.name !== '',
  );
  return admin ? admin.name : null;
}

/**
 * Whether `user` is the author of the database skill `skill` (a personal skill). A personal skill is resolved and
 * readable by its author alone, whatever role anyone else holds, an administrator included: the ACL that lets a
 * skill be shared, or made public, does not widen it.
 * @param {{ id?: string, _id?: unknown } | null | undefined} user the verified session's user
 * @param {{ author?: unknown } | null | undefined} skill
 */
function ownsPersonalSkill(user, skill) {
  if (!tenantActive()) {
    return true;
  }
  const uid = String(user?._id ?? user?.id ?? '');
  const author = skill?.author == null ? '' : String(skill.author);
  return uid !== '' && uid === author;
}

/**
 * Express middleware for a route that writes a personal skill (behind the session auth): 403 for a person whose role does not
 * hold `skills.create`, with the capability named so the page can say which one.
 */
function requireSkillCreate(req, res, next) {
  if (canCreateSkills(req.user)) {
    return next();
  }
  return res.status(403).json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'skills.create' });
}

/**
 * Whether `user` owns a record stamped `stampedUserId` (`ownsRecord` in `src/tenant/scope.mjs`): a record is its stamped
 * user's alone, and one with no stamp is nobody's. With `TENANT_ACCESS` set but unreadable the head fails closed: nothing is
 * anyone's.
 */
function ownsRecord(user, stampedUserId) {
  if (!tenantActive() && !isOutsider(user)) {
    return true;
  }
  const uid = String(user?.id ?? user?._id ?? '');
  return uid !== '' && uid === stampedUserId;
}

/** What the rendered files carry where the head puts the signed-in person's memory bank (`src/tenant/memory-bank.mjs`). */
const BANK_PLACEHOLDER = '{{VERA_USER_BANK}}';
/** A head user id restricted to what is safe in a bank name and in a URL path. */
const USER_KEY = /^[a-z0-9-]{1,64}$/;

/**
 * The memory bank `user` reads and writes, as `bankFor` in `src/tenant/memory-bank.mjs` names it: the installation's
 * owner keeps the memory server's bare `identity` (the bank that exists today, no migration), anyone else gets
 * `<identity>-<user id>`. Null, so the caller refuses, when the person is a guest, this installation has no per-person memory, the session has
 * no user id, or the id is not lowercase letters, digits and hyphens: such an id never becomes part of a bank name.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user the verified session's user
 * @returns {string | null}
 */
function bankOf(user) {
  if (isGuest(user)) {
    return null;
  }
  const identity = tenantAccess(user?.tenantId)?.memoryServer?.identity;
  if (typeof identity !== 'string' || identity === '') {
    return null;
  }
  if (isOwner(user)) {
    return identity;
  }
  const uid = String(user?.id ?? user?._id ?? '');
  const key = uid.toLowerCase();
  return USER_KEY.test(key) ? `${identity}-${key}` : null;
}

/** The owner's email, lowercase, or '' when `TENANT_ACCESS` names none. */
const ownerEmail = () => normalizeEmail(tenantAccess()?.owner);

/**
 * Whether company sign-in lets only listed or invited people join (`auth.joinPolicy: roster`, rendered as `joinPolicy` in `TENANT_ACCESS`).
 * Anything but `domain` is `roster`, a value that cannot be read included: the tenant layer fails closed, so a `TENANT_ACCESS` nobody can parse lists nobody.
 */
const joinsByRoster = () => tenantActive() && tenantAccess()?.joinPolicy !== 'domain';

/** Whether an address may sign in under the roster policy by being listed: the owner, a member of a declared role, or of `member`. */
function isListedAddress(email) {
  const wanted = normalizeEmail(email);
  return (
    wanted !== '' &&
    (wanted === ownerEmail() ||
      rosterRoleOf(wanted) !== null ||
      (tenantActive() && lists(tenantAccess()?.member?.members, wanted)))
  );
}

/** Every address a roster of the tenant file names, a declared role's or `member.members`, normalized. */
function rosteredEmails() {
  const access = tenantAccess();
  const rosters = [...(Array.isArray(access?.roles) ? access.roles : []), access?.member ?? {}];
  return sumOf(rosters, (role) => (Array.isArray(role.members) ? role.members : []))
    .map(normalizeEmail)
    .filter((email) => email !== '');
}

/**
 * The declared role (`roles[].members`) the person's account takes on the head, the administrators' one else the first of
 * the file that lists `email`, as `{ name, admin }`, or null: the owner, and a person only the built-in member role covers,
 * are in none. The role an invite gives is this one, read from the file when the link is made and again when it is used,
 * never taken from a request.
 * @param {string} email
 * @returns {{ name: string, admin: boolean } | null}
 */
function rosterRoleOf(email) {
  const wanted = normalizeEmail(email);
  if (!tenantActive() || wanted === '' || wanted === ownerEmail()) {
    return null;
  }
  const role = rostersOf(tenantAccess(), wanted)[0];
  return role ? { name: String(role.name), admin: role.admin === true } : null;
}

/**
 * Whether `actor` may make an invite or a reset link for `email`, and why not: `users.manage` first; never the owner (their
 * password is the operator's); and the rule the Settings service applies to a role change, "you can only give what you hold":
 * an administrator may for anyone else, anyone else only for a person who holds nothing they do not hold themselves, so a
 * link is never a way to become, or to act as, someone with more.
 * @param {{ email?: string } | null | undefined} actor the verified session's user
 * @param {string} email the person the link is for
 * @returns {{ ok: true } | { ok: false, reason: 'forbidden' | 'owner' | 'beyond' }}
 */
function mayManagePerson(actor, email) {
  if (!can(actor, 'users.manage')) {
    return { ok: false, reason: 'forbidden' };
  }
  const target = normalizeEmail(email);
  if (target === '' || target === ownerEmail()) {
    return { ok: false, reason: 'owner' };
  }
  const mine = accessOf(actor);
  if (mine.kind === 'admin') {
    return { ok: true };
  }
  const theirs = accessOf({ email: target });
  if (
    theirs.kind === 'admin' ||
    [...theirs.grants].some((capability) => !mine.grants.has(capability))
  ) {
    return { ok: false, reason: 'beyond' };
  }
  return { ok: true };
}

/** What the installation's own team is called: its name in the tenant file, else the product's. */
const homeTeamName = (tenantId) =>
  tenantAccess(tenantId)?.teams?.name ?? process.env.APP_TITLE ?? 'Vera';

module.exports = {
  CAPABILITIES,
  ALL,
  BANK_PLACEHOLDER,
  homeTeamName,
  tenantAccess,
  tenantActive,
  accessOf,
  holdsGrant,
  cannotConnect,
  permissionFrom,
  can,
  grantsOf,
  canUseVoice,
  isOwnVoice,
  holdOwnVoices,
  holdsOwnVoice,
  installationVoices,
  canPickVoice,
  canReachConnector,
  offeredInTurn,
  personServer,
  isServiceServer,
  isGoogleServer,
  reachableServers,
  settingsAccess,
  SECTIONS,
  sectionsOf,
  canSee,
  requireSection,
  isOwner,
  canUseLearnedSkills,
  canCreateSkills,
  ownsPersonalSkill,
  requireSkillCreate,
  canShareChats,
  requireSharing,
  publicLinksAllowed,
  canSharePublicly,
  isInternalAddress,
  shareExpiryDays,
  sharableRoleNames,
  adminRoleName,
  ownsRecord,
  bankOf,
  rosterRoleOf,
  mayManagePerson,
  joinsByRoster,
  isListedAddress,
  rosteredEmails,
};
