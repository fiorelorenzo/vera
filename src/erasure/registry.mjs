// The map of everything an installation holds about a person: what each store holds, how erasing the person treats it and who does it. It is the one list the
// erasure is judged against: `registry.test.mjs` fails when a service, a volume, a backup source or a database model of the product is not in it.
//
// One store:
//   id        what the person and the administrator are told of it (`com_erase_store_<id>` in the head's locales)
//   by        who erases it: `head` (the head, on its database and files), a compose service (through its `POST /erase`), `self:<service>` (that service
//             drops it by itself once the account is gone), or `none` (nothing of a person is erased there, and `holds` or `why` says so)
//   how       `erase` | `pass-on` (what other people use stays, the owner's from then on, without the person's name) | `pseudonymise` (the record stays,
//             the person replaced by an opaque id) | `keep` (stays, `why` says why)
//   holds     what of a person is there
//   models    database models of the head (and its native collections)
//   backup    backup sources (`../install/backup/sources.mjs`)
//   services  compose services whose state this store is
//   volumes   compose volumes
import { featuresFromTenant } from "../tenant/service-values.mjs";
import { loopbackServerPort, DEFAULT_CODE_PORT } from "../tenant/tenant.mjs";
import { DEFAULT_ARTIFACTS_PORT, artifactsPortFor } from "../tenant/artifacts-config.mjs";
import { MEMORY_GATE_PORT } from "../services/memory-gate/gate-key.mjs";
import { settingsUrlFor } from "../render/render-env.mjs";
import { ERASE_PATH } from "./route.mjs";

export const STORES = [
  // ---- the head: its database and its files ----------------------------------------------------------------------
  {
    id: "account", by: "head", how: "erase",
    holds: "the account, password hash, sessions, passkeys, API keys of their own, stored connector tokens, per-person settings",
    models: ["User", "Session", "Passkey", "Token", "Key", "PluginAuth", "AgentApiKey", "RefreshTokenBridge", "HookSettings", "Config", "TenantInvited", "TenantAccessEnded", "TenantAddressChange"],
    services: ["mongodb"], backup: ["head"],
  },
  {
    id: "chats", by: "head", how: "erase",
    holds: "conversations, messages, attached files and generated pictures, shared links, tags, presets, favorites, the head's own memory notes, scheduled chats and their runs, approvals and the queued work of their chats",
    models: ["Conversation", "Message", "File", "ToolCall", "SharedLink", "ConversationTag", "Preset", "ToolFavorite", "MemoryEntry", "Matter", "InitiativeCheck", "Schedule", "ScheduleRun", "AgentQueuedTurn", "AgentQueuedTurnSequence", "AgentTriggerDelivery", "AgentTriggerLaneSequence", "AgentTriggerUserPurge", "ApprovalDecision", "ToolApprovalGrant", "SubagentContent", "StoredResponse", "quickprompts"],
    services: ["meilisearch"], backup: ["data/uploads", "data/images", "compose:librechat-data"], volumes: ["librechat-data"],
  },
  {
    id: "creations", by: "head", how: "erase",
    holds: "agents, prompts, head skills, connectors, actions and code environments they made, shared ones included",
    models: ["Agent", "Assistant", "Prompt", "PromptGroup", "Skill", "SkillFile", "SkillDeletion", "SkillUploadIntent", "MCPServer", "Action", "CodeEnvironment"],
  },
  {
    id: "shared-projects", by: "head", how: "pass-on",
    holds: "projects they shared with colleagues (the record is the head's chat project; its pages are the projects service's); unshared ones are erased",
    models: ["ChatProject"],
  },
  {
    id: "grants", by: "head", how: "erase",
    holds: "what was shared with them, their group memberships and role grants, the guests they invited",
    models: ["AclEntry", "Group", "SystemGrant", "TenantGuest"],
  },
  { id: "usage", by: "head", how: "erase", holds: "their spending ledger and balance", models: ["Transaction", "Balance"] },
  { id: "machines", by: "head", how: "erase", holds: "paired machines, their keys, pairings and calls", models: ["Machine", "MachinePairing", "MachineCall"] },
  {
    id: "channels", by: "head", how: "erase",
    holds: "chat channels linked to them (Slack) and their runs",
    models: ["ChannelIdentity", "ChannelRun", "ChannelLane", "ChannelReply", "ChannelFeedback", "ChannelFeedbackEvent", "SlackThreadRoute", "SlackInstall"],
  },
  { id: "devices", by: "head", how: "erase", holds: "push subscriptions of their devices and which of them is in use", backup: ["push"] },
  { id: "head-audit", by: "head", how: "pseudonymise", holds: "the head's audit log: who changed grants and roles, from where", models: ["AuditLog"], why: "an audit record that can be erased is not one; the person is replaced by an opaque id and the chain is sealed again" },

  // ---- services --------------------------------------------------------------------------------------------------
  {
    id: "memory", by: "memory-gate", how: "erase",
    holds: "their own memory archive (Hindsight bank), the cleanup's themes, conflicts, map and state of it, and their memory pause",
    services: ["memory-gate", "memory-map", "hindsight", "hindsight-relay", "hindsight-loopback"], backup: ["hindsight", "compose:hindsight-data"], volumes: ["hindsight-data"],
  },
  { id: "files", by: "workspace", how: "erase", holds: "their workspace files and their trash, the home of their sandbox runs; runs in progress are stopped", services: ["workspace"], backup: ["workspace"] },
  { id: "sandbox-logs", by: "workspace", how: "erase", holds: "which addresses their sandbox runs reached (the egress proxy's logs and socket)", services: ["sandbox-egress"] },
  { id: "artifacts", by: "artifacts", how: "pass-on", holds: "artifacts they published (those shared with others stay, the owner's), their name in others' readers, their opening times", services: ["artifacts"], backup: ["artifacts"] },
  { id: "pages", by: "pages", how: "erase", holds: "saved drafts and documents", services: ["pages"], backup: ["svc-state"] },
  { id: "projects", by: "projects", how: "pass-on", holds: "the pages of their projects and every version of them (shared projects stay, without their name in the history), their frame for new ones, proposals", services: ["projects"], backup: ["svc-state"] },
  { id: "skills", by: "skills", how: "erase", holds: "their library (skills, rules, machine notes) in every version, the learner's notes of their conversations; team skills they wrote stay without their name", services: ["skills"], backup: ["skills"] },
  { id: "watches", by: "watch", how: "erase", holds: "their watched addresses and alerts", services: ["watch"], backup: ["svc-state"] },
  { id: "questions", by: "escalation", how: "erase", holds: "questions, password requests and handoffs waiting for them, and their notices", services: ["escalation"], backup: ["svc-state"] },
  { id: "delegated-work", by: "code", how: "erase", holds: "cards they delegated to Vera Code, their runners, their linked sessions and preferences", services: ["code"], backup: ["svc-state"] },

  // ---- the Settings service: the tenant file, the accounts and browsers it manages -------------------------------
  { id: "browsers", by: "settings", how: "erase", holds: "their browser profiles: cookies and sessions of every site they signed in to; running browsers are stopped", services: ["settings", "browser-broker", "browser-live", "docker-guard", "docker-guard-lazy"], backup: ["browser:*"] },
  {
    id: "linked-accounts", by: "settings", how: "erase",
    holds: "their WhatsApp, Telegram and Google accounts and their Claude or ChatGPT plans, signed out and revoked at the provider where it offers that",
    services: ["openwa", "telegram-mcp", "telegram-gate", "telegram-login", "gws-accounts", "subscription-proxy"],
    volumes: ["openwa-data", "telegram-data"],
    backup: ["compose:openwa-data", "compose:telegram-data", "data/gws-accounts", "data/subscription-proxy"],
  },
  { id: "connectors", by: "settings", how: "erase", holds: "their own connectors, voices and machine keys, with their credentials", backup: ["credentials", "credentials-shared"] },
  { id: "roster", by: "settings", how: "erase", holds: "their address in the tenant file: roles, push routing, model grants, key grants", services: [], backup: ["tenant", "config"] },
  { id: "records", by: "settings", how: "pseudonymise", holds: "the Settings audit trail, history, jobs and the secrets broker's ledger and audit chain", services: ["secrets-broker"], backup: ["state"], why: "an audit record and an undo history stay usable; the person is replaced by an opaque id" },

  // ---- dropped by their own service once the account is gone --------------------------------------------------------
  { id: "scheduled-notices", by: "self:routine-notify", how: "erase", holds: "which runs of theirs were already announced (ids only)", services: ["routine-notify"] },
  { id: "usage-alerts", by: "self:budget-guard", how: "erase", holds: "which usage alerts were already sent, and account windows", services: ["budget-guard"] },

  // ---- what stays --------------------------------------------------------------------------------------------------
  { id: "shared-memory", by: "none", how: "keep", holds: "what they added to the shared memory", why: "the installation's knowledge stays; it carries only the account id, which names nobody once the account is gone" },
  { id: "backups", by: "none", how: "keep", holds: "copies of all of the above", why: "a backup is one encrypted file and is not rewritten; it is gone when it expires or is deleted" },
  { id: "logs", by: "none", how: "keep", holds: "service and proxy logs naming accounts, and the usage guard's own log", why: "logs are not rewritten; container logs rotate away", services: ["proxy", "head-switch", "api", "api-next", "self-monitor", "activator", "websearch"], volumes: ["proxy-data", "proxy-config"], backup: ["compose:proxy-data", "compose:proxy-config"] },
  { id: "outside", by: "none", how: "keep", holds: "what reached outside services: messages sent, tracker cards, conversations sent to model providers, the team Google server's own token store", why: "it is theirs or those services' to remove", services: ["gws"], backup: ["data/gws"] },
  { id: "their-machines", by: "none", how: "keep", holds: "copies of skills, memory and connectors on machines they paired", why: "the machine is theirs; its key is revoked and nothing more reaches it" },
  { id: "plumbing", by: "none", how: "keep", holds: "the installation's own configuration: who set up a team channel or a sync is an account id there", why: "it is the installation's, and an account id names nobody once the account is gone", models: ["Role", "AccessRole", "AgentCategory", "Banner", "AgentChannel", "ChannelScope", "ResponseScope", "MCPName", "ResourceLock", "OpenIDRefreshFlight", "SkillSyncCredential", "SkillSyncStatus", "SlackInstallGeneration", "SlackRoute", "SlackWorkspace", "TenantErasure"], services: ["docker-guard-sandbox", "docker-guard-settings", "docker-guard-monitor"] },
];

const unique = (values) => [...new Set(values)];

/** The stores a person is told of, by who erases them. */
export const storesOf = (by) => STORES.filter((store) => store.by === by).map((store) => store.id);

/** The services the head asks, in the order it asks them: the Settings service last, since what it changes restarts the head and services. */
export const ERASURE_SERVICES = ["escalation", "code", "workspace", "artifacts", "pages", "watch", "projects", "skills", "memory-gate", "settings"];

export const covered = (field) => unique(STORES.flatMap((store) => store[field] ?? []));

/**
 * Where the head asks each service of `ERASURE_SERVICES` this tenant runs (`TENANT_ERASURE`, written by `render-env.mjs`). A service the tenant does not run
 * has no address: the Settings service then says whether it left files behind.
 * @returns {{ services: Record<string, string>, stores: Record<string, string[]> }}
 */
export function erasureTargets(tenant) {
  const features = featuresFromTenant(tenant);
  const loopback = (port) => `http://127.0.0.1:${port}${ERASE_PATH}`;
  const server = (name) => {
    const entry = (tenant.servers ?? []).find((s) => s.name === name);
    const port = entry && loopbackServerPort(entry);
    return port ? loopback(port) : null;
  };
  const addresses = {
    escalation: features.escalation ? loopback(8321) : null,
    code: features.code ? loopback(tenant.code?.port ?? DEFAULT_CODE_PORT) : null,
    workspace: features.workspace ? server("workspace") : null,
    artifacts: features.artifacts ? loopback(artifactsPortFor(tenant) ?? DEFAULT_ARTIFACTS_PORT) : null,
    pages: features.pages ? server("pages") : null,
    watch: features.watch ? server("watch") : null,
    projects: features.projects ? server("projects") : null,
    skills: features.skills && tenant.skills ? loopback(tenant.skills.port) : null,
    "memory-gate": features.memory ? loopback(MEMORY_GATE_PORT) : null,
    settings: features.settings ? `${settingsUrlFor(tenant)}${ERASE_PATH}` : null,
  };
  return {
    services: Object.fromEntries(ERASURE_SERVICES.filter((name) => addresses[name]).map((name) => [name, addresses[name]])),
    stores: Object.fromEntries(["head", ...ERASURE_SERVICES].map((by) => [by, storesOf(by)])),
  };
}
