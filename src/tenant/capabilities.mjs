// Who may do what on an installation: the closed list of product capabilities and the one
// function every surface asks, `can(tenant, who, capability)`.
//
// A person is known by their email, taken from the signed identity the head sends (`identity.mjs`). Their
// role is NOT sent by the head: it is read from the tenant file, which stays the source of truth
// (`sync-roles.mjs` converges the head's own role records onto the same file):
//
//   - the installation's owner (`access.owner`) and the members of the role marked `admin: true` are
//     administrators: every capability, every voice, every connector, except those that belong to one person
//     (`voices[].owner`, `servers[].owner`), which are that person's alone, administrators included;
//   - a person listed in declared roles (`roles[].members`) holds what all of them give: the grants, voices, connectors, models and sections add up, and no
//     role takes anything away from another;
//   - everyone else holds the built-in member role (`access.member`), whose default grants are none. It is a role and not a floor: somebody listed in a role
//     holds it too only where `access.member.members` names them.
//
// The capabilities are a different axis from the head's own feature permissions (`PERMISSION_CAPABILITIES`,
// `roles[].capabilities`) and admin-area capabilities (`SYSTEM_CAPABILITIES`, `roles[].system`): those are
// the LibreChat fork's, pushed to it by `sync-roles`; these are the product's, enforced by the host services
// and by the head's tenant routes, and a role carries both.
//
//   settings.read      see the Settings area and its history
//   settings.write     change features, voices, connectors, appearance; undo a change
//   credentials.write  set, replace or remove a credential (never read one back)
//   users.manage       change who holds which role
//   browser.use        use one's own browser profiles, their panel and "take control"
//   skills.create      write personal skills in the head's own skills page; a personal skill is its author's alone
//   connectors.add_supported  add a connector from the catalog of supported ones; the connector is what the catalog lists, nothing else
//   connectors.add_custom     add a connector by its address, one the catalog does not list
//   browsers.add       make a new, empty browser profile
//   secrets.write      name a machine key, grant it to machines and set its value; a machine reads one only through its grant, never by this capability
//   sharing            share one of one's own chats, read only, with chosen colleagues or a role of the installation (`sections.mjs` writes it into the head's SHARED_LINKS bits);
//                      opening what was shared with one needs no grant, and it never makes a link anyone can open
//   sharing.public     open a chat one shares to anyone who has the link, without signing in; held by administrators until a role is given it, does nothing without
//                      `sharing`, and nothing at all while `sharing.publicLinks` is off
//   teams.create       make a team (with `features.teams`);
//   teams.invite       invite to one's team somebody who has an account; `teams.invite.new` anybody, since a new address makes an account;
//   sharing.guests     invite a guest from outside the installation, from a share dialog, to read what one shares with them (a chat or an artifact, read only);
//                      held by administrators until a role is given it, and not implied by `sharing`: a guest is someone the installation does not otherwise know
//   outside.connect    let an app into Vera as oneself and make a key for a program, with `features.outside` (`outside.mjs`); never a guest
//   desktop.use        have an agent work in a desktop app for oneself, with `features.desktop` (experimental); held by administrators until a role is given
//                      it, and never by a guest, who holds no grant at all
//
// The three additions are held per role like the rest, and today's grants already hold them, so nobody loses what they can do
// (`IMPLIED`): `settings.write` holds all three (whoever may change the connectors may add one) and `browser.use` holds `browsers.add` (a person who
// uses their own browser profiles has always made them). A role that holds one of the three alone (a supported connector but not a custom one)
// can do that addition and nothing else of `settings.write`: the Settings service checks each addition against it (`src/services/settings`).
//
// A second, independent axis is what a person SEES of Vera: the sections of the rail (`SECTIONS` below). A role
// carries `sections` (the built-in member role too: `access.member.sections`); unset, a person sees every section, which is
// what every person saw before the list existed, so an installation that never names one changes nothing. The owner and the
// members of the admin role see every section. `agents` (the person's own agents in the head's builder) is the one section
// that also depends on the installation: with `access.agents: central` (the default) nobody builds agents in the head, an
// administrator included, because the voices are edited in Settings only; with `personal`, the roles whose sections hold
// `agents` do. Chats and the browser panel (`browser.use`) are not sections: chats are always on and the panel is a
// capability. A role's sections decide what the rail shows, what our own page routes answer and which of the head's role
// permission bits `sync-roles` writes (`sections.mjs`).
//
// `browser.use` is held per role like every other capability; the `settings.*`, `credentials.write`
// and `users.manage` grants are read from the file the same way.
//
// Pure: no I/O, no import of the tenant schema (the schema imports this file for the names).

import { serviceGate } from "./service-servers.mjs";

export const CAPABILITIES = Object.freeze(["settings.read", "settings.write", "credentials.write", "users.manage", "browser.use", "skills.create", "connectors.add_supported", "connectors.add_custom", "browsers.add", "secrets.write", "sharing", "sharing.guests", "sharing.public", "outside.connect", "desktop.use", "accounts.google", "accounts.services", "accounts.whatsapp", "accounts.telegram", "accounts.machine", "accounts.plan", "accounts.github", "accounts.key", "teams.create", "teams.invite", "teams.invite.new"]);

/** What a grant holds besides itself: the additions that `settings.write` and `browser.use` already allowed before they were capabilities of their own. */
export const IMPLIED = Object.freeze({
  "settings.write": Object.freeze(["connectors.add_supported", "connectors.add_custom", "browsers.add"]),
  "browser.use": Object.freeze(["browsers.add"]),
  "teams.invite.new": Object.freeze(["teams.invite"]),
});

/** `grants` and what they imply (`IMPLIED`), as a set. */
const withImplied = (grants) => {
  const held = new Set(grants);
  for (const grant of grants) for (const also of IMPLIED[grant] ?? []) held.add(also);
  return held;
};

/** The kinds of account a person connects for themselves, each under a permission an administrator gives. Each is theirs alone: nobody else's chat reaches it. */
export const ACCOUNT_KINDS = Object.freeze(["google", "services", "whatsapp", "telegram", "browser", "machine", "plan", "github", "key"]);

/** The permission of each kind: the grants that are given for it, the last of them the one that is asked. A browser of one's own is using it and making it. */
export const ACCOUNT_GRANTS = Object.freeze({
  google: Object.freeze(["accounts.google"]),
  services: Object.freeze(["accounts.services"]),
  whatsapp: Object.freeze(["accounts.whatsapp"]),
  telegram: Object.freeze(["accounts.telegram"]),
  browser: Object.freeze(["browser.use", "browsers.add"]),
  machine: Object.freeze(["accounts.machine"]),
  plan: Object.freeze(["accounts.plan"]),
  github: Object.freeze(["accounts.github"]),
  key: Object.freeze(["accounts.key"]),
});

/** The kinds that are a connector of the tenant file (the rest are not servers). */
export const CONNECTOR_KINDS = Object.freeze(["google", "services", "whatsapp", "telegram"]);

/**
 * The kinds that took no permission before there was one: a tenant file that does not say `access.ownAccounts: by-permission` (an installation from then) keeps them
 * everybody's, so an update takes nothing from anybody. `install` writes the key, and People and roles writes it when one of them is first taken from somebody.
 */
export const UNGATED_BEFORE = Object.freeze(["machine", "plan", "github"]);
export const BY_PERMISSION = "by-permission";

/** The grants of the people of `source` (a declared role, or `access.member`): its list, what that implies, and what the installation gave everybody before. */
export function sourceGrants(tenant, source) {
  const held = withImplied(source?.grants ?? []);
  if (tenant && tenant.access?.ownAccounts !== BY_PERMISSION) for (const kind of UNGATED_BEFORE) held.add(ACCOUNT_GRANTS[kind].at(-1));
  return held;
}

/**
 * How `grants` let their holder connect their own account of `kind`: `"open"` (the kind's permission), `"grant"` (no permission of the kind, but the one to add
 * supported connectors, which connected one's own before and still does, with what it asks besides), or null.
 */
function accountWith(grants, kind) {
  if (!ACCOUNT_KINDS.includes(kind)) throw new Error(`unknown account kind "${kind}" (known: ${ACCOUNT_KINDS.join(", ")})`);
  if (grants.has(ACCOUNT_GRANTS[kind].at(-1))) return "open";
  return CONNECTOR_KINDS.includes(kind) && grants.has("connectors.add_supported") ? "grant" : null;
}

/** `accountWith` for `who`; an administrator holds everything. */
export const accountAccess = (tenant, who, kind) => accountWith(accessOf(tenant, who).grants, kind);

/** Whether `who` may connect a connector of their own of any kind from the list. */
export const mayConnectSome = (tenant, who) => CONNECTOR_KINDS.some((kind) => accountAccess(tenant, who, kind) !== null);

/** The kinds `who` may not connect. */
export const cannotConnect = (tenant, who) => ACCOUNT_KINDS.filter((kind) => accountAccess(tenant, who, kind) === null);

/** The kinds the people of `source` may not connect, for the head, which does not judge the file's grants by itself. */
export const sourceCannotConnect = (tenant, source) => ACCOUNT_KINDS.filter((kind) => accountWith(sourceGrants(tenant, source), kind) === null);

/** In a `voices` or `connectors` list: every voice, every server. */
export const ALL = "*";

/** The names the built-in roles go by in answers and logs; the head's own role records are `ADMIN` and `USER`. */
export const ROLE_ADMIN = "admin";
export const ROLE_MEMBER = "member";

export const normalizeEmail = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");

/** The installation's owner's email, lowercase, or null. */
export const ownerEmail = (tenant) => normalizeEmail(tenant?.access?.owner) || null;

const emailOf = (who) => normalizeEmail(typeof who === "string" ? who : who?.email);

const lists = (members, email) => email !== "" && (members ?? []).some((each) => normalizeEmail(each) === email);

/** Every address a roster of the file lists, a declared role's or `access.member.members`, normalized. The owner only if a roster names them. */
export const rosteredEmails = (tenant) => [...(tenant?.roles ?? []).flatMap((role) => role.members ?? []), ...(tenant?.access?.member?.members ?? [])].map(normalizeEmail).filter(Boolean);

/**
 * The declared roles that list `who`, the administrators' first and then in the file's order. The first of them is the one role the head's account takes,
 * which holds one (`sync-roles.mjs`).
 */
export function rostersOf(tenant, who) {
  const email = emailOf(who);
  const listed = (tenant?.roles ?? []).filter((role) => lists(role.members, email));
  return [...listed.filter((role) => role.admin), ...listed.filter((role) => !role.admin)];
}

/** The blocks `who` draws from: their declared roles, and `access.member` when they are in none or it names them. */
function blocksOf(tenant, who) {
  // No address, no role: somebody outside the installation is a caller with none (`scope.mjs`, `callerOf`).
  if (emailOf(who) === "") return { declared: [], member: null };
  const declared = rostersOf(tenant, who);
  const member = declared.length === 0 || lists(tenant?.access?.member?.members, emailOf(who));
  return { declared, member: member ? (tenant?.access?.member ?? {}) : null };
}

/**
 * The roles a person holds: `{ kind: "admin" | "custom" | "member", names, blocks }`. `names` is what a grant to a role is matched against (`member` for the
 * built-in one), `blocks` the role objects whose lists add up (none for an administrator, who holds everything). The owner is `admin` whatever any roster
 * says, and only that. An unknown email is a member; an empty one holds no role.
 */
export function rolesOf(tenant, who) {
  const email = emailOf(who);
  if (email && email === ownerEmail(tenant)) return { kind: "admin", names: [ROLE_ADMIN], blocks: [] };
  const { declared, member } = blocksOf(tenant, who);
  const kind = declared[0]?.admin ? "admin" : declared.length > 0 ? "custom" : "member";
  return { kind, names: [...declared.map((role) => role.name), ...(member ? [ROLE_MEMBER] : [])], blocks: kind === "admin" ? [] : [...declared, ...(member ? [member] : [])] };
}

const listOf = (value) => (Array.isArray(value) && value.length > 0 ? value : [ALL]);

/** What `read` answers for every block, each thing once, in the order met. */
const sumOf = (blocks, read) => [...new Set(blocks.flatMap((block) => [...read(block)]))];

/**
 * Whether `who` sees the voice picker: the `voicePicker` switch of any role that lists them (an administrator's included: the
 * owner, who is an administrator whatever any role says, still follows the roles that list them, which is how the owner keeps
 * the picker for themself with the others' off), else the built-in member role's. Off (the default) is no picker and a new
 * chat on the default voice.
 */
function pickerOf(tenant, who) {
  const { declared, member } = blocksOf(tenant, who);
  return [...declared, member].some((block) => block?.voicePicker === true);
}

/**
 * What a person holds, over all their roles: `{ email, roles, kind, grants: Set<string>, voices: string[], connectors: string[], models: string[], voicePicker: boolean }`.
 * `voices` and `connectors` hold `"*"` for everything (a role that lists none holds every one), else the ids and server names allowed. `models` is the model
 * references (`<provider id>/<model id>`) the person may pick besides their voice's own: `["*"]` for an administrator, else
 * what their roles list, empty (the voice's own model only) when none names any. `voicePicker` is whether they see the
 * voice picker: a switch of a role of theirs, off by default, for an administrator too.
 */
export function accessOf(tenant, who) {
  const { kind, names: roles, blocks } = rolesOf(tenant, who);
  const email = emailOf(who);
  const voicePicker = pickerOf(tenant, who);
  if (kind === "admin") return { email, roles, kind, grants: new Set(CAPABILITIES), voices: [ALL], connectors: [ALL], models: [ALL], voicePicker };
  return {
    email,
    roles,
    kind,
    grants: new Set(sumOf(blocks, (block) => sourceGrants(tenant, block))),
    voices: sumOf(blocks, (block) => listOf(block.voices)),
    connectors: sumOf(blocks, (block) => listOf(block.connectors)),
    models: sumOf(blocks, (block) => block.models ?? []),
    voicePicker,
  };
}

/** Whether `who` sees the voice picker (`accessOf().voicePicker`). */
export const canPickVoice = (tenant, who) => accessOf(tenant, who).voicePicker;

/** The model references `who` may pick besides their voice's own (`["*"]`: every model). */
export const modelsOf = (tenant, who) => accessOf(tenant, who).models;

/** Whether `who` (an email or anything with one) holds `capability`. An unknown capability name is a bug and throws. */
export function can(tenant, who, capability) {
  if (!CAPABILITIES.includes(capability)) throw new Error(`unknown capability "${capability}" (known: ${CAPABILITIES.join(", ")})`);
  return accessOf(tenant, who).grants.has(capability);
}

/** The capabilities `who` holds, in the list's order. */
export const grantsOf = (tenant, who) => CAPABILITIES.filter((capability) => can(tenant, who, capability));

const allows = (list, id) => list.includes(ALL) || list.includes(id);

/** The email a voice (`voices[].owner`) or a server (`servers[].owner`) belongs to, lowercase, or null when it is shared. */
const ownerOf = (entry) => normalizeEmail(entry?.owner) || null;

/** The email the voice `voiceId` belongs to (`voices[].owner`), or null when it is shared. */
export const voiceOwner = (tenant, voiceId) => ownerOf((tenant?.voices ?? []).find((voice) => voice.id === voiceId));

/**
 * Whether `who` may talk to the voice `voiceId`: a voice with an owner (`voices[].owner`) is that person's alone, the
 * installation's owner and every administrator included; any other voice is held by the roles whose `voices` list it.
 */
export function canUseVoice(tenant, who, voiceId) {
  const owner = voiceOwner(tenant, voiceId);
  if (owner !== null) return owner === emailOf(who);
  return allows(accessOf(tenant, who).voices, voiceId);
}

/**
 * Whether `who` reaches the server `serverName`: the installation's own services (`service-servers.mjs`) by what governs each (a
 * capability or a section, else everyone), any other server by whether the person's role lists it. Ownership of a private server is
 * `scope.mjs`'s question.
 */
export function canUseConnector(tenant, who, serverName) {
  const server = (tenant?.servers ?? []).find((entry) => entry.name === serverName);
  const gate = serviceGate(server);
  if (gate !== null) return gateAllows(tenant, who, gate);
  const owner = ownerOf(server);
  if (owner !== null) return owner === emailOf(who);
  return allows(accessOf(tenant, who).connectors, serverName);
}

/** The connector a role's `connectors` list names for reading the web: the websearch service (`servers[].name`). */
export const WEB_CONNECTOR = "websearch";

/**
 * Whether a role (or `access.member`, `source`) may use the model's own web search. The head gates a provider's native search
 * tool by the role's `WEB_SEARCH.USE` bit, not by the MCP mount, so the bit follows what the web already was: a connector. A role that
 * lists the websearch connector, or lists none (every connector), holds it.
 */
export const holdsWeb = (tenant, source) => allows(listOf(source?.connectors), WEB_CONNECTOR);

/** Whether `who` passes an installation service's gate: it names a capability or a section the person holds, or names neither. */
export function gateAllows(tenant, who, gate) {
  if (gate.capability !== undefined && !can(tenant, who, gate.capability)) return false;
  return gate.section === undefined || canSee(tenant, who, gate.section);
}

// ---- what a person sees of Vera ----------------------------------------------------------------------------

/**
 * The sections of the rail a role can be given, in the order a person reads them. `agents` is a person's own agents in the
 * head's builder (only with `access.agents: personal`); `connections` is the Connections page (the connectors a person added for
 * themselves, the ones they sign in to with their own account, and their own browsers; it replaced the MCP settings panel). Chats, the browser panel (`browser.use`) and, for those who hold `settings.read`, the Settings area are not sections.
 */
export const SECTIONS = Object.freeze(["agents", "skills", "schedules", "files", "connections", "artifacts", "memory", "approvals"]);

/** Where agents are made: `central` (the voices, edited in Settings only; the default) or `personal` (people may build their own too). */
export const AGENT_MODES = Object.freeze(["central", "personal"]);

/** `access.agents` as it applies: anything but `personal` is `central`. */
export const agentMode = (tenant) => (tenant?.access?.agents === "personal" ? "personal" : "central");

/** The sections a role lists, or every section when it lists none (the list is unset): what a person saw before the list existed. */
const sectionList = (source) => (Array.isArray(source?.sections) ? source.sections : SECTIONS);

/**
 * The sections `who` sees, in `SECTIONS` order: every one for an administrator, else what their roles list together, and never
 * `agents` unless the installation lets people build agents (`access.agents: personal`).
 * @returns {Set<string>}
 */
export function sectionsOf(tenant, who) {
  const { kind, blocks } = rolesOf(tenant, who);
  const listed = new Set(kind === "admin" ? SECTIONS : sumOf(blocks, sectionList));
  const personal = agentMode(tenant) === "personal";
  return new Set(SECTIONS.filter((section) => listed.has(section) && (personal || section !== "agents")));
}

/** Whether `who` sees `section`. An unknown section name is a bug and throws. */
export function canSee(tenant, who, section) {
  if (!SECTIONS.includes(section)) throw new Error(`unknown section "${section}" (known: ${SECTIONS.join(", ")})`);
  return sectionsOf(tenant, who).has(section);
}
