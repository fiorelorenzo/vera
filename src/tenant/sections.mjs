// The head's role permission bits a role's sections need.
//
// A role carries two things that reach the head's own role documents: `capabilities` (the raw bits, written by hand, an
// Advanced setting) and `sections` (what the role's people see of Vera, `capabilities.mjs`). `sync-roles.mjs` writes one map
// from both: a bit is held when the role names it OR one of its held sections needs it. Chats are always on, so the bits that
// let a person talk to the voices are always held: AGENTS.USE (every voice is an agent) and MCP_SERVERS.USE (the head refuses
// every MCP tool, a voice's included, to a role without it: measured 2026-10-21, a member's chat failed with "none are
// available"). A custom role created by the Settings area names no bits at all, and before this file it could not open a
// conversation.
//
// WEB_SEARCH.USE is the one bit that follows a connector instead of a section: the websearch connector in the role's `connectors` list
// (`holdsWeb`). The head strips a provider's own search tool from a turn whose role lacks the bit, and the voices of a model that
// searches natively (`hasNativeWebSearch`) carry that tool instead of an MCP one.
//
// SHARED_LINKS (and the people picker that chooses who opens a link) follows the `sharing` capability the same way SKILLS.CREATE follows `skills.create`: it is no
// section, so it is written by `sectionPermissions` and not listed in `sectionBits`. The head's ADMIN document gets the same bits (`adminPermissions`): an administrator holds every capability.
//
// Only the sections the head has a permission bit for appear in `sectionBits`; `files`, `connections`, `artifacts` and
// `approvals` have none (our own page routes and the rail answer for them, `docs/administer/multi-user.md`). Pure: no I/O.
import { SECTIONS, agentMode, holdsWeb } from "./capabilities.mjs";

/** The bits a person always needs to talk to the voices: every voice is an agent, and its tools are MCP tools. */
export const ALWAYS_BITS = Object.freeze({ AGENTS: ["USE"], MCP_SERVERS: ["USE"] });

/**
 * The head's own memory (LibreChat's panel of what it remembers) is off wherever Hindsight is the memory (`buildMemory`), and there the head takes these bits from every role at each start: a sync that
 * gave them back would make a person's access depend on which of the two ran last.
 */
const nativeMemory = (tenant) => tenant?.models?.providers !== undefined && tenant.features?.memory !== true;

/**
 * `{ <section>: { <TYPE>: [bits] } }`: the bits each section needs, for this tenant. A section the head has no bit for maps to
 * nothing. `agents` needs AGENTS.CREATE; `connections` (the Connections page and the connector check's routes) has no bit of its own, since MCP_SERVERS.USE is
 * what every voice's tools need: the page's routes and its rail entry answer for it (`requireSection`); `memory` maps to the
 * head's own memory only where that is on.
 */
export function sectionBits(tenant) {
  return {
    agents: { AGENTS: ["CREATE"] },
    // CREATE is not a section bit: with several users it follows the `skills.create` capability (`sectionPermissions`).
    skills: { SKILLS: ["USE", "CREATE"] },
    schedules: { SCHEDULES: ["USE", "CREATE"] },
    files: {},
    connections: {},
    artifacts: {},
    memory: nativeMemory(tenant) ? { MEMORIES: ["USE", "CREATE", "UPDATE", "READ"] } : {},
    approvals: {},
  };
}

/** The sections a role's own list holds: its list, else every section (`capabilities.mjs`, `sectionsOf`), without `agents` unless personal. */
export function heldSections(tenant, source) {
  const listed = Array.isArray(source?.sections) ? source.sections : SECTIONS;
  const personal = agentMode(tenant) === "personal";
  return SECTIONS.filter((section) => listed.includes(section) && (personal || section !== "agents"));
}

/**
 * What each type's bits say for `source` (a role, or the built-in member role): `{ <TYPE>: { <BIT>: boolean } }` over exactly the
 * bits the sections can touch plus the always-on ones. A held section's bits are true, a section the role lacks has its bits
 * false. Used for the USER document, where only these bits are written and every other one is left as it is.
 */
export function sectionPermissions(tenant, source) {
  const held = new Set(heldSections(tenant, source));
  const out = {};
  const set = (type, bit, value) => {
    out[type] ??= {};
    // A bit two sections share is held when either holds it.
    out[type][bit] = (out[type][bit] ?? false) || value;
  };
  for (const [type, bits] of Object.entries(ALWAYS_BITS)) for (const bit of bits) set(type, bit, true);
  for (const [section, types] of Object.entries(sectionBits(tenant))) {
    for (const [type, bits] of Object.entries(types)) for (const bit of bits) set(type, bit, held.has(section));
  }
  // With several users, writing a skill of one's own is the `skills.create` capability, not the section's: the page opens
  // with the section (SKILLS.USE) and a person without the capability cannot create one.
  out.SKILLS.CREATE = held.has("skills") && (source?.grants ?? []).includes("skills.create");
  // Sharing one's own chats is the `sharing` capability, not a section: CREATE (make the link) and SHARE (choose who opens it) follow it together. PUBLIC, a link
  // anyone can open, also takes the installation's switch and `sharing.public`.
  const shares = (source?.grants ?? []).includes("sharing");
  const publicly = shares && tenant.sharing?.publicLinks === true && (source?.grants ?? []).includes("sharing.public");
  out.SHARED_LINKS = { CREATE: shares, SHARE: shares, SHARE_PUBLIC: publicly };
  // Choosing who opens it is searching the installation's people and roles, so the picker's users and roles follow the same capability; groups never (the head
  // narrows the search itself to the roster, `api/server/services/tenantChatShare.js`).
  out.PEOPLE_PICKER = { VIEW_USERS: shares, VIEW_GROUPS: false, VIEW_ROLES: shares };
  // A provider's own web search is gated by the head on WEB_SEARCH.USE, and that bit follows the web connector, not a section.
  out.WEB_SEARCH = { USE: holdsWeb(tenant, source) };
  return out;
}

/** The bits the head's ADMIN document holds that follow a capability: an administrator holds every capability, so a public link wherever the installation allows one. */
export const adminPermissions = (tenant) => ({ SHARED_LINKS: { CREATE: true, SHARE: true, SHARE_PUBLIC: tenant.sharing?.publicLinks === true } });
