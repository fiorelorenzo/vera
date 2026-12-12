// Who may do what on an installation (LOR-639): the closed list of product capabilities and the one
// function every surface asks, `can(tenant, who, capability)`.
//
// A person is known by their email, taken from the signed identity the head sends (`identity.mjs`). Their
// role is NOT sent by the head: it is read from the tenant file, which stays the source of truth
// (`sync-roles.mjs` converges the head's own role records onto the same file):
//
//   - the installation's owner (`access.owner`) and the members of the role marked `admin: true` are
//     administrators: every capability, every voice, every connector, except those that belong to one person
//     (`voices[].owner`, `servers[].owner`, LOR-1122), which are that person's alone, administrators included;
//   - a member of a declared role (`roles[].members`) holds that role's `grants`, `voices`, `connectors`;
//   - everyone else holds the built-in member role (`access.member`), whose default grants are none.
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
//   dispatch.use       start workers, see and answer one's own runs and questions
//   browser.use        use one's own browser profiles, their panel and "take control"
//   skills.create      write personal skills in the head's own skills page (LOR-708); a personal skill is its author's alone
//   connectors.add_supported  add a connector from the catalog of supported ones (LOR-770); the connector is what the catalog lists, nothing else
//   connectors.add_custom     add a connector by its address (LOR-770), one the catalog does not list
//   browsers.add       make a new, empty browser profile (LOR-770)
//   repositories.add   add a repository of one's own (LOR-940); held by `dispatch.use`
//   secrets.write      name a machine key, grant it to machines and set its value (LOR-975); a machine reads one only through its grant, never by this capability
//
// The three additions (LOR-770) are held per role like the rest, and today's grants already hold them, so nobody loses what they can do
// (`IMPLIED`): `settings.write` holds all three (whoever may change the connectors may add one) and `browser.use` holds `browsers.add` (a person who
// uses their own browser profiles has always made them). A role that holds one of the three alone (a supported connector but not a custom one)
// can do that addition and nothing else of `settings.write`: the Settings service checks each addition against it (`src/services/settings`).
//
// A second, independent axis (LOR-696) is what a person SEES of Vera: the sections of the rail (`SECTIONS` below). A role
// carries `sections` (the built-in member role too: `access.member.sections`); unset, a person sees every section, which is
// what every person saw before the list existed, so an installation that never names one changes nothing. The owner and the
// members of the admin role see every section. `agents` (the person's own agents in the head's builder) is the one section
// that also depends on the installation: with `access.agents: central` (the default) nobody builds agents in the head, an
// administrator included, because the voices are edited in Settings only; with `personal`, the roles whose sections hold
// `agents` do. Chats, the browser panel (`browser.use`) and the task tray (`dispatch.use`) are not sections: chats are always on and the other two are
// capabilities. A role's sections decide what the rail shows, what our own page routes answer and which of the head's role
// permission bits `sync-roles` writes (`sections.mjs`).
//
// `dispatch.use` and `browser.use` are held per role like every other capability; the `settings.*`, `credentials.write`
// and `users.manage` grants are read from the file the same way.
//
// Pure: no I/O, no import of the tenant schema (the schema imports this file for the names).

import { serviceGate } from "./service-servers.mjs";
import { parseRepoUrl } from "./repo-url.mjs";

export const CAPABILITIES = Object.freeze(["settings.read", "settings.write", "credentials.write", "users.manage", "dispatch.use", "browser.use", "skills.create", "connectors.add_supported", "connectors.add_custom", "browsers.add", "repositories.add", "secrets.write"]);

/** What a grant holds besides itself (LOR-770): the additions that `settings.write` and `browser.use` already allowed before they were capabilities of their own. */
export const IMPLIED = Object.freeze({
  "settings.write": Object.freeze(["connectors.add_supported", "connectors.add_custom", "browsers.add"]),
  "browser.use": Object.freeze(["browsers.add"]),
  // LOR-940: whoever may start a run on a repository may add their own.
  "dispatch.use": Object.freeze(["repositories.add"]),
});

/** `grants` and what they imply (`IMPLIED`), as a set. */
const withImplied = (grants) => {
  const held = new Set(grants);
  for (const grant of grants) for (const also of IMPLIED[grant] ?? []) held.add(also);
  return held;
};

/** In a `voices` or `connectors` list: every voice, every server. */
export const ALL = "*";

/** The names the built-in roles go by in answers and logs; the head's own role records are `ADMIN` and `USER`. */
export const ROLE_ADMIN = "admin";
export const ROLE_MEMBER = "member";

export const normalizeEmail = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");

/** The installation's owner's email, lowercase, or null. */
export const ownerEmail = (tenant) => normalizeEmail(tenant?.access?.owner) || null;

const emailOf = (who) => normalizeEmail(typeof who === "string" ? who : who?.email);

/**
 * The role a person holds: `{ name, kind: "admin" | "member" | "custom", role }` (`role` is the declared role
 * for `custom`). An unknown or empty email is a member.
 */
export function roleOf(tenant, who) {
  const email = emailOf(who);
  if (email && email === ownerEmail(tenant)) return { name: ROLE_ADMIN, kind: "admin" };
  for (const role of tenant?.roles ?? []) {
    if (!email || !(role.members ?? []).some((m) => normalizeEmail(m) === email)) continue;
    return role.admin ? { name: role.name, kind: "admin", role } : { name: role.name, kind: "custom", role };
  }
  return { name: ROLE_MEMBER, kind: "member" };
}

const listOf = (value) => (Array.isArray(value) && value.length > 0 ? value : [ALL]);

/**
 * Whether `who` sees the voice picker (LOR-761): the `voicePicker` switch of the declared role that lists their email (an
 * administrator's included: the owner, who is an administrator whatever any role says, still follows the role that lists them,
 * which is how the owner keeps the picker for themself with the others' off), else the built-in member role's. Off (the
 * default) is no picker and a new chat on the default voice.
 */
function pickerOf(tenant, who) {
  const email = emailOf(who);
  const listed = email ? (tenant?.roles ?? []).find((role) => (role.members ?? []).some((m) => normalizeEmail(m) === email)) : undefined;
  return (listed ?? tenant?.access?.member)?.voicePicker === true;
}

/**
 * What a person holds: `{ email, role, kind, grants: Set<string>, voices: string[], connectors: string[], models: string[], voicePicker: boolean, approval: { maxMode, allowPatterns } }`.
 * `voices` and `connectors` are `["*"]` for everything, else the ids and server names allowed. `models` (LOR-699) is the model
 * references (`<provider id>/<model id>`) the person may pick besides their voice's own: `["*"]` for an administrator, else
 * the role's list, which is empty (the voice's own model only) when it names none. `voicePicker` (LOR-761) is whether they see the
 * voice picker: a switch of their role, off by default, for an administrator too. `approval` (LOR-1120) is what their role leaves of how their assignments ask for approval
 * (`approval.mjs`): `maxMode` is the most permissive approval mode they may pick (null: any) and `allowPatterns` whether they may name commands that never ask; an administrator holds no bound.
 */
export function accessOf(tenant, who) {
  const found = roleOf(tenant, who);
  const email = emailOf(who);
  const voicePicker = pickerOf(tenant, who);
  if (found.kind === "admin") return { email, role: found.name, kind: found.kind, grants: new Set(CAPABILITIES), voices: [ALL], connectors: [ALL], models: [ALL], voicePicker, approval: { maxMode: null, allowPatterns: true } };
  const source = found.kind === "custom" ? found.role : tenant?.access?.member ?? {};
  const approval = { maxMode: source.approval?.maxMode ?? null, allowPatterns: source.approval?.allowPatterns !== false };
  return { email, role: found.name, kind: found.kind, grants: withImplied(source.grants ?? []), voices: listOf(source.voices), connectors: listOf(source.connectors), models: [...(source.models ?? [])], voicePicker, approval };
}

/** Whether `who` sees the voice picker (`accessOf().voicePicker`). */
export const canPickVoice = (tenant, who) => accessOf(tenant, who).voicePicker;

/** The model references `who` may pick besides their voice's own (`["*"]`: every model). */
export const modelsOf = (tenant, who) => accessOf(tenant, who).models;

/**
 * Whether `who` is offered the repository `name` (LOR-781): a repository an administrator added from Settings may be offered to chosen roles only
 * (`dispatch.repos[].roles`: a declared role's name, or `member`); every other repository, and every repository with no such list, is offered to everyone,
 * and an administrator is offered all of them. `who: null` is the host itself (the command line).
 *
 * LOR-940: a personal repository (`dispatch.repos[].owners`) is offered to its owners only, an administrator included. A folder whose name is in
 * `leaving` (the dispatch service is removing it: its entry is gone, or its last owner left) is offered to nobody until it is gone.
 */
export function canUseRepo(tenant, who, name, { leaving = new Set() } = {}) {
  if (leaving.has(name)) return false;
  if (who === null || who === undefined) return true;
  const entry = (tenant?.dispatch?.repos ?? []).find((repo) => {
    const parsed = parseRepoUrl(repo.url, { host: tenant.dispatch.repoHost });
    return parsed.ok && parsed.name === name;
  });
  if (entry?.owners !== undefined) {
    const email = emailOf(who);
    return email !== "" && entry.owners.some((owner) => normalizeEmail(owner) === email);
  }
  const found = roleOf(tenant, who);
  if (found.kind === "admin") return true;
  if (entry === undefined || entry.roles === undefined) return true;
  return entry.roles.includes(found.name);
}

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
 * Whether `who` may talk to the voice `voiceId` (LOR-1122): a voice with an owner (`voices[].owner`) is that person's alone, the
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
 * Whether a role (or `access.member`, `source`) may use the model's own web search (LOR-721). The head gates a provider's native search
 * tool by the role's `WEB_SEARCH.USE` bit, not by the MCP mount, so the bit follows what the web already was: a connector. A role that
 * lists the websearch connector, or lists none (every connector), holds it.
 */
export const holdsWeb = (tenant, source) => allows(listOf(source?.connectors), WEB_CONNECTOR);

/** Whether `who` passes an installation service's gate: it names a capability or a section the person holds, or names neither. */
export function gateAllows(tenant, who, gate) {
  if (gate.capability !== undefined && !can(tenant, who, gate.capability)) return false;
  return gate.section === undefined || canSee(tenant, who, gate.section);
}

// ---- what a person sees of Vera (LOR-696) ----------------------------------------------------------------------------

/**
 * The sections of the rail a role can be given, in the order a person reads them. `agents` is a person's own agents in the
 * head's builder (only with `access.agents: personal`); `connections` is the Connections page (LOR-838: the connectors a person added for
 * themselves, the ones they sign in to with their own account, and their own browsers; it replaced the MCP settings panel). Chats, the browser panel (`browser.use`), the task
 * tray (`dispatch.use`) and, for those who hold `settings.read`, the Settings area are not sections.
 */
export const SECTIONS = Object.freeze(["agents", "skills", "schedules", "files", "connections", "artifacts", "memory", "approvals"]);

/** Where agents are made: `central` (the voices, edited in Settings only; the default) or `personal` (people may build their own too). */
export const AGENT_MODES = Object.freeze(["central", "personal"]);

/** `access.agents` as it applies: anything but `personal` is `central`. */
export const agentMode = (tenant) => (tenant?.access?.agents === "personal" ? "personal" : "central");

/** The sections a role lists, or every section when it lists none (the list is unset): what a person saw before the list existed. */
const sectionList = (source) => (Array.isArray(source?.sections) ? source.sections : SECTIONS);

/**
 * The sections `who` sees, in `SECTIONS` order: every one for an administrator, else their role's list (the member role's for
 * everyone in no declared role), and never `agents` unless the installation lets people build agents (`access.agents: personal`).
 * @returns {Set<string>}
 */
export function sectionsOf(tenant, who) {
  const found = roleOf(tenant, who);
  const source = found.kind === "admin" ? { sections: SECTIONS } : found.kind === "custom" ? found.role : tenant?.access?.member;
  const listed = new Set(sectionList(source));
  const personal = agentMode(tenant) === "personal";
  return new Set(SECTIONS.filter((section) => listed.has(section) && (personal || section !== "agents")));
}

/** Whether `who` sees `section`. An unknown section name is a bug and throws. */
export function canSee(tenant, who, section) {
  if (!SECTIONS.includes(section)) throw new Error(`unknown section "${section}" (known: ${SECTIONS.join(", ")})`);
  return sectionsOf(tenant, who).has(section);
}
