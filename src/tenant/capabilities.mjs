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
//   browser.use        use one's own browser profiles, their panel and "take control"
//   skills.create      write personal skills in the head's own skills page; a personal skill is its author's alone
//   connectors.add_supported  add a connector from the catalog of supported ones; the connector is what the catalog lists, nothing else
//   connectors.add_custom     add a connector by its address, one the catalog does not list
//   browsers.add       make a new, empty browser profile
//   secrets.write      name a machine key, grant it to machines and set its value; a machine reads one only through its grant, never by this capability
//
// Connecting one's OWN accounts is not a grant: it is everybody's, unless the installation says otherwise (`ACCOUNT_KINDS`, `accountAccess` below). The capabilities
// above that are about connectors keep what only an administrator hands out: a connector for everybody (Settings) and one by its address or a command.
//
//   sharing            share one of one's own chats, read only, with chosen colleagues or a role of the installation (`sections.mjs` writes it into the head's SHARED_LINKS bits);
//                      opening what was shared with one needs no grant, and it never makes a link anyone can open
//   sharing.public     open a chat one shares to anyone who has the link, without signing in; held by administrators until a role is given it, does nothing without
//                      `sharing`, and nothing at all while `sharing.publicLinks` is off
//   sharing.guests     invite a guest from outside the installation, from a share dialog, to read what one shares with them (a chat or an artifact, read only);
//                      held by administrators until a role is given it, and not implied by `sharing`: a guest is someone the installation does not otherwise know
//   outside.connect    let an app into Vera as oneself and make a key for a program, with `features.outside` (`outside.mjs`); never a guest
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

export const CAPABILITIES = Object.freeze(["settings.read", "settings.write", "credentials.write", "users.manage", "browser.use", "skills.create", "connectors.add_supported", "connectors.add_custom", "browsers.add", "secrets.write", "sharing", "sharing.guests", "sharing.public", "outside.connect"]);

/** What a grant holds besides itself: the additions that `settings.write` and `browser.use` already allowed before they were capabilities of their own. */
export const IMPLIED = Object.freeze({
  "settings.write": Object.freeze(["connectors.add_supported", "connectors.add_custom", "browsers.add"]),
  "browser.use": Object.freeze(["browsers.add"]),
});

/** `grants` and what they imply (`IMPLIED`), as a set. */
const withImplied = (grants) => {
  const held = new Set(grants);
  for (const grant of grants) for (const also of IMPLIED[grant] ?? []) held.add(also);
  return held;
};

/**
 * The kinds of account a person connects for themselves, which everybody may unless it is refused: `access.notAllowed` (everybody but the administrators), and
 * `notAllowed` of their role (`access.member.notAllowed` for those in no role). Each is theirs alone: nobody else's chat reaches it.
 */
export const ACCOUNT_KINDS = Object.freeze(["google", "services", "whatsapp", "telegram", "browser", "machine", "plan", "github"]);

/**
 * The grant a kind took before connecting one's own was everybody's. A role written then, with a `grants` list and no `notAllowed`, keeps being judged by it: what the
 * file says explicitly stays. The kinds not listed never took one.
 */
const GRANT_OF_ACCOUNT = Object.freeze({
  google: "connectors.add_supported",
  services: "connectors.add_supported",
  whatsapp: "connectors.add_supported",
  telegram: "connectors.add_supported",
  browser: "browsers.add",
});

/** What the personal browser is made of: using one's own profiles (`browser.use`) and making one (`browsers.add`). */
const BROWSER_GRANTS = Object.freeze(["browser.use", "browsers.add"]);

/**
 * How the people of `source` (a declared role, or `access.member`) may connect their own account of `kind`: `"open"` (everybody's), `"grant"` (a role written before,
 * which holds the grant it took), or null (not allowed).
 */
export function sourceAccount(tenant, source, kind) {
  if (!ACCOUNT_KINDS.includes(kind)) throw new Error(`unknown account kind "${kind}" (known: ${ACCOUNT_KINDS.join(", ")})`);
  // A file with no `access` block names no installation anybody is in.
  if (!tenant?.access || tenant.access.notAllowed?.includes(kind) || source?.notAllowed?.includes(kind)) return null;
  const grant = GRANT_OF_ACCOUNT[kind];
  if (grant === undefined || source?.notAllowed !== undefined || source?.grants === undefined) return "open";
  return withImplied(source.grants).has(grant) ? "grant" : null;
}

/** The declared role whose lists judge `found` (`roleOf`), or the built-in member role. */
const sourceOf = (tenant, found) => (found.kind === "custom" ? found.role : tenant?.access?.member ?? {});

/** `sourceAccount` for `who`; an administrator is never limited. */
export function accountAccess(tenant, who, kind) {
  const found = roleOf(tenant, who);
  return found.kind === "admin" ? "open" : sourceAccount(tenant, sourceOf(tenant, found), kind);
}

/** Whether a `notAllowed` list names `kind` for `who`, as against a role written before whose grants never held it. An administrator is never limited. */
export function accountRefused(tenant, who, kind) {
  const found = roleOf(tenant, who);
  if (found.kind === "admin") return false;
  return Boolean(tenant?.access?.notAllowed?.includes(kind) || sourceOf(tenant, found).notAllowed?.includes(kind));
}

/** The kinds that are a connector of the tenant file (the rest are not servers). */
export const CONNECTOR_KINDS = Object.freeze(["google", "services", "whatsapp", "telegram"]);

/** Whether `who` may connect a connector of their own of any kind from the list. */
export const mayConnectSome = (tenant, who) => CONNECTOR_KINDS.some((kind) => accountAccess(tenant, who, kind) !== null);

/** The kinds `who` may not connect. */
export const accountsNotAllowed = (tenant, who) => ACCOUNT_KINDS.filter((kind) => accountAccess(tenant, who, kind) === null);

/** The grants of the people of `source`: its list, what that implies, and the browser of their own where it is allowed. */
export function sourceGrants(tenant, source) {
  const held = withImplied(source?.grants ?? []);
  const browser = sourceAccount(tenant, source, "browser");
  if (browser === "open") for (const grant of BROWSER_GRANTS) held.add(grant);
  else if (browser === null) for (const grant of BROWSER_GRANTS) held.delete(grant);
  return held;
}

/** The grants the people of `source` hold only because connecting one's own is everybody's: nothing anyone gave them. */
export function sourceOwnGrants(tenant, source) {
  const listed = withImplied(source?.grants ?? []);
  return [...sourceGrants(tenant, source)].filter((grant) => !listed.has(grant));
}

/** The kinds the people of `source` may not connect. */
export const sourceRefusals = (tenant, source) => ACCOUNT_KINDS.filter((kind) => sourceAccount(tenant, source, kind) === null);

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
 * Whether `who` sees the voice picker: the `voicePicker` switch of the declared role that lists their email (an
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
 * What a person holds: `{ email, role, kind, grants: Set<string>, ownGrants: Set<string>, voices: string[], connectors: string[], models: string[], voicePicker: boolean }`.
 * `ownGrants` are the grants they hold only because connecting one's own is everybody's (the browser): nothing anyone gives them.
 * `voices` and `connectors` are `["*"]` for everything, else the ids and server names allowed. `models` is the model
 * references (`<provider id>/<model id>`) the person may pick besides their voice's own: `["*"]` for an administrator, else
 * the role's list, which is empty (the voice's own model only) when it names none. `voicePicker` is whether they see the
 * voice picker: a switch of their role, off by default, for an administrator too.
 */
export function accessOf(tenant, who) {
  const found = roleOf(tenant, who);
  const email = emailOf(who);
  const voicePicker = pickerOf(tenant, who);
  if (found.kind === "admin") return { email, role: found.name, kind: found.kind, grants: new Set(CAPABILITIES), ownGrants: new Set(), voices: [ALL], connectors: [ALL], models: [ALL], voicePicker };
  const source = sourceOf(tenant, found);
  return { email, role: found.name, kind: found.kind, grants: sourceGrants(tenant, source), ownGrants: new Set(sourceOwnGrants(tenant, source)), voices: listOf(source.voices), connectors: listOf(source.connectors), models: [...(source.models ?? [])], voicePicker };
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
