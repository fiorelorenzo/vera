// What the head is told about who may do what: `access`, the roles' product grants and member emails, and the
// servers that belong to one person, as the one JSON object `render-env.mjs` writes into `librechat.env` as `TENANT_ACCESS`.
// Nothing secret: emails, role names, capability names, voice ids and server names, all of which the tenant file already
// holds in the clear. The head resolves a person's role from this object by the same rule `capabilities.mjs` applies (the
// owner and the members of the admin role are administrators, a member of a declared role holds its grants, everyone else
// holds `member`), so the two cannot disagree on a fixture: `docs/administer/multi-user.md` carries the rule and the tests carry vectors.
// `grants` are resolved here (`sourceGrants`), and `cannotConnect` with them: the head does not judge the file's lists by itself.
import { normalizeEmail, sourceCannotConnect, sourceGrants } from "./capabilities.mjs";
import { ownerUserIdOf } from "./scope.mjs";
import { personalServer } from "./memory-bank.mjs";
import { isDesktopService, serviceGates, notGivableReason } from "./service-servers.mjs";

/**
 * What an access says apart from who holds each role: the part a running head cannot take, having started on it beside its
 * configuration. The head has a copy (`services/tenantAccess.js`).
 */
export const withoutMembers = ({ roles = [], ...rest }) => ({ ...rest, roles: roles.map(({ members: _members, ...role }) => role) });

/** The placeholder a rendered header carries for the head to replace, per request, with the signed identity of the signed-in person, minted for the audience after the colon. */
export const identityPlaceholder = (aud) => `{{VERA_IDENTITY:${aud}}}`;

/**
 * The tenant servers the head must sign the signed-in person's identity into (host services of this installation that scope
 * what they do to a user; `skills` is the skills service, whose chat tools act on the signed-in person's own library), as `{ <server name>: <audience> }`: the `dispatch` server is the dispatch service, the `watch`
 * server is the watcher, `pages` and `artifacts` are the services that keep each person's documents, `websearch` runs `web_research` on the signed-in person's own accounts. (A browser mount that hands
 * its screen over has no header to fill: its shim forwards what the head signed for the escalation service in the call's `_meta`, `browser-guard/handoff-tools.mjs`; the `escalation` server a voice mounts for the same tools is the one
 * the head fills.)
 */
export function identityServers(tenant) {
  const out = {};
  for (const server of tenant.servers) {
    if (server.name === "dispatch") out[server.name] = "dispatch";
    else if (server.name === "escalation") out[server.name] = "escalation";
    else if (server.name === "watch") out[server.name] = "watch";
    else if (server.name === "pages") out[server.name] = "pages";
    // Not by name alone: a third party's server called `projects` is never handed a signed identity.
    else if (server.name === "projects" && server.auth?.ref === "PROJECTS_API_KEY") out[server.name] = "projects";
    else if (server.name === "code" && server.auth?.ref === "CODE_API_KEY") out[server.name] = "code";
    else if (server.name === "planning" && server.auth?.ref === "PLANNING_API_KEY") out[server.name] = "planning";
    else if (server.name === "code-reader" && server.auth?.ref === "CODE_READER_API_KEY") out[server.name] = "code-read";
    else if (server.name === "artifacts") out[server.name] = "artifacts";
    else if (server.name === "skills") out[server.name] = "skills";
    else if (server.name === "workspace") out[server.name] = "workspace";
    else if (isDesktopService(server)) out[server.name] = "workspace";
    else if (server.name === "websearch") out[server.name] = "websearch";
  }
  return out;
}

/** `{ sections }` for a role that lists some, nothing for one that lists none (every section): an unset list is not a key. */
const sectionsKey = (source) => (Array.isArray(source.sections) ? { sections: source.sections } : {});

/** `{ <server name>: why }` of the servers a team cannot be given. */
const notGivable = (servers) => Object.fromEntries((servers ?? []).map((server) => [server.name, notGivableReason(server)]).filter(([, why]) => why !== null));

/**
 * The object, or null for a tenant with no `access` at all (the schema requires one). The head needs the owner and the roles
 * to tell the person who may open Settings from a second account somebody created by hand.
 */
export function accessForHead(tenant) {
  if (!tenant.access) return null;
  const memory = personalServer(tenant);
  return {
    owner: normalizeEmail(tenant.access.owner),
    // Company sign-in only: who may join (`auth.joinPolicy`); the head's sign-in refuses an unlisted address under `roster`.
    ...(tenant.auth?.kind === "oidc" ? { joinPolicy: tenant.auth.joinPolicy } : {}),
    ownerUserId: ownerUserIdOf(tenant),
    // Where agents are made, and the sections each role sees. A list left out is every section: JSON drops
    // an `undefined`, and the head reads an absent `sections` as "all", the rule `capabilities.mjs` applies.
    agents: tenant.access.agents,
    // Present only where the installation has teams; its own team's name, where the file gives one.
    ...(tenant.features?.teams === true ? { teams: { ...(tenant.access.team ? { name: tenant.access.team.name } : {}), notGivable: notGivable(tenant.servers) } } : {}),
    // The models a person may pick besides their voice's own (`models`: a list of `<provider id>/<model id>`, empty = the voice's own only).
    // Whether a person sees the voice picker (`voicePicker`, off unless the role says so; the administrator role carries it too).
    // `members`, those who hold the member role beside their declared ones, only where the file names any.
    member: { grants: [...sourceGrants(tenant, tenant.access.member)], cannotConnect: sourceCannotConnect(tenant, tenant.access.member), voices: tenant.access.member.voices, connectors: tenant.access.member.connectors, models: tenant.access.member.models, voicePicker: tenant.access.member.voicePicker === true, ...sectionsKey(tenant.access.member), ...(tenant.access.member.members?.length ? { members: tenant.access.member.members.map(normalizeEmail) } : {}) },
    roles: tenant.roles.map((role) => ({
      name: role.name,
      admin: role.admin === true,
      members: role.members.map(normalizeEmail),
      grants: role.admin ? [] : [...sourceGrants(tenant, role)],
      cannotConnect: role.admin ? [] : sourceCannotConnect(tenant, role),
      voices: role.voices,
      connectors: role.connectors,
      models: role.admin ? [] : role.models,
      voicePicker: role.voicePicker === true,
      ...(role.admin ? {} : sectionsKey(role)),
    })),
    identityServers: identityServers(tenant),
    // The installation's own services, with what decides who reaches each (`service-servers.mjs`); a role's `connectors`
    // list does not.
    serviceServers: serviceGates(tenant.servers),
    googleServers: tenant.servers
      .filter((server) => server.hosted?.kind === "google-workspace" || server.auth?.kind === "oauth-user")
      .map((server) => server.name),
    serverOwners: Object.fromEntries(tenant.servers.filter((server) => server.owner).map((server) => [server.name, normalizeEmail(server.owner)])),
    // A voice with an owner is that person's alone, an administrator included; the head applies it where `canUseVoice` is asked.
    voiceOwners: Object.fromEntries((tenant.voices ?? []).filter((voice) => voice.owner).map((voice) => [voice.id, normalizeEmail(voice.owner)])),
    ...(memory ? { memoryServer: { name: memory.name, identity: memory.identity } } : {}),
  };
}
