// The map of everything an installation holds about a person: what each store holds, how erasing the person treats it and who does it, and what the person's
// own export carries of it. It is the one list the erasure and the export are judged against: `registry.test.mjs` fails when a service, a volume, a backup
// source, a database model or collection, or a state file of a service is not in it, and when a store says neither what the export gives of it nor why not.
//
// One store:
//   id        what the person and the administrator are told of it (`com_erase_store_<id>` in the head's locales)
//   by        who erases it: `head` (the head, on its database and files), a compose service (through its `POST /erase`), `self:<service>` (that service
//             drops it by itself once the account is gone), or `none` (nothing of a person is erased there, and `holds` or `why` says so)
//   how       `erase` | `pass-on` (what other people use stays, the owner's from then on, without the person's name) | `pseudonymise` (the record stays,
//             the person replaced by an opaque id) | `keep` (stays, `why` says why)
//   holds     what of a person is there
//   byAddress it is matched by their address too: the address is given back only after this store has finished
//   models    database models of the head and its packages
//   collections  database collections kept with no model of their own
//   state     files and folders the services keep in their state directories, by name
//   backup    backup sources (`../install/backup/sources.mjs`)
//   services  compose services whose state this store is
//   volumes    compose volumes
//   export     what of theirs their export holds. Its exporter is the head's (`tenantExportHead.js`) or the service's `export.mjs`, run by `by`
//              (`exportBy` when that is not who erases it)
//   noExport   why their export holds nothing of it
import { featuresFromTenant } from "../tenant/service-values.mjs";
import { loopbackServerPort, DEFAULT_CODE_PORT, DEFAULT_CODE_READER_PORT } from "../tenant/tenant.mjs";
import { DEFAULT_ARTIFACTS_PORT, artifactsPortFor } from "../tenant/artifacts-config.mjs";
import { MEMORY_GATE_PORT } from "../services/memory-gate/gate-key.mjs";
import { settingsUrlFor } from "../render/render-env.mjs";
import { ERASE_PATH, EXPORT_PATH } from "./route.mjs";

export const STORES = [
  // ---- the head: its database and its files ----------------------------------------------------------------------
  {
    id: "account", export: "their profile and settings, the devices they signed in from, the names of their keys, the apps they let in from outside and the record of their calls", by: "head", how: "erase", byAddress: true,
    holds: "the account, password hash, sessions (company sign-in's too), passkeys, API keys of their own, stored connector tokens, per-person settings, bans, the addresses they had, the apps they let in from outside with their choices and the record of their calls, the devices they signed in from and what was mailed to them",
    models: ["User", "Session", "Passkey", "Token", "Key", "PluginAuth", "AgentApiKey", "RefreshTokenBridge", "HookSettings", "Config", "TenantInvited", "TenantAccessEnded", "TenantAddressChange", "VeraSession", "TenantOutsideAccess", "TenantOutsideChoice", "TenantOutsideState", "TenantOutsideCall", "TenantOutsideAsk", "TenantProgramKey", "TenantProgramRun", "TenantSignInDevice", "TenantMailSend"],
    collections: ["tenantoutsideasks", "tenantoutsideaccesses", "mcp_authorization_fence_retries", "logs", "tenantaddresses"],
    services: ["mongodb"], backup: ["head"],
  },
  {
    id: "chats", export: "their chats and messages as JSON and Markdown, attached files and pictures as they are, shared links, tags, presets, memory notes, scheduled chats and their runs", by: "head", how: "erase",
    holds: "conversations, messages, attached files, avatars and generated pictures (on disk, S3 or Azure), search documents, shared links, tags, presets, favorites, the head's own memory notes, scheduled chats and their runs, approvals, paused and queued work of their chats",
    models: ["Conversation", "Message", "File", "ToolCall", "SharedLink", "ConversationTag", "Preset", "ToolFavorite", "MemoryEntry", "Matter", "InitiativeCheck", "Schedule", "ScheduleRun", "AgentQueuedTurn", "AgentQueuedTurnSequence", "AgentTriggerDelivery", "AgentTriggerLaneSequence", "AgentTriggerUserPurge", "ApprovalDecision", "ToolApprovalGrant", "SubagentContent", "StoredResponse"],
    collections: ["quickprompts", "agent_paused_jobs", "mcp_last_tool_lists", "agent_checkpoints", "agent_checkpoint_writes", "agent_checkpoint_stores", "agent_checkpoint_deletions", "conversations", "messages", "schedules", "scheduleruns", "sharedlinks"],
    services: ["meilisearch"], backup: ["data/uploads", "data/images", "compose:librechat-data"], volumes: ["librechat-data"],
  },
  {
    id: "creations", export: "their agents (the ones they made for themselves and their draft too), prompts, head skills, connectors (name and server origin) and actions (domain)", by: "head", how: "erase", byAddress: true,
    holds: "agents, prompts, head skills, connectors, actions and code environments they made, shared ones included",
    models: ["Agent", "PersonAgent", "Assistant", "Prompt", "PromptGroup", "Skill", "SkillFile", "SkillDeletion", "SkillUploadIntent", "MCPServer", "Action", "CodeEnvironment"],
    collections: ["agents", "prompts", "promptgroups", "mcpservers", "mcpnames", "projects"],
  },
  {
    id: "shared-projects", export: "the chat projects they own: name, description and instructions, with the earlier texts of those", by: "head", how: "pass-on",
    holds: "projects they ever shared with colleagues (the record is the head's chat project; its pages are the projects service's); never shared ones are erased; the earlier texts of a project's instructions go with it, and who made a change is blanked",
    models: ["ChatProject", "VeraProjectVersion"],
    collections: ["tenantsharedprojects"],
  },
  {
    id: "grants", export: "their teams, groups and role grants and the guests they invited; what others shared with them is the others'", by: "head", how: "erase",
    holds: "what was shared with them and when they opened a chat of it, their group memberships and role grants, the guests they invited, their teams",
    models: ["AclEntry", "Group", "SystemGrant", "TenantGuest", "VeraMembership", "VeraTeam", "VeraTeamGive"],
    collections: ["groups", "tokens", "pluginauths", "users"],
  },
  { id: "usage", export: "their spending ledger and balance", by: "head", how: "erase", holds: "their spending ledger and balance", models: ["Transaction", "Balance"] },
  { id: "machines", export: "their paired machines and the calls made on them", by: "head", how: "erase", holds: "paired machines, their keys, pairings and calls", models: ["Machine", "MachinePairing", "MachineCall"] },
  {
    id: "channels", export: "the chat channels linked to them", by: "head", how: "erase",
    holds: "chat channels linked to them (Slack) and their runs",
    models: ["ChannelIdentity", "ChannelRun", "ChannelLane", "ChannelReply", "ChannelFeedback", "ChannelFeedbackEvent", "SlackThreadRoute", "SlackInstall"],
  },
  { id: "devices", noExport: "the push addresses of their devices are keys that reach them, nothing they wrote", by: "head", how: "erase", holds: "push subscriptions of their devices and which of them is in use", backup: ["push"], state: ["subscriptions.json", "presence.json", "closed-tags.json", "sent-tags", "close-requests", "librechat-vapid.json"] },
  { id: "head-audit", noExport: "the installation's audit record, which names others", by: "head", how: "pseudonymise", byAddress: true, holds: "the head's audit log: who changed grants and roles, from where", models: ["AuditLog"], why: "an audit record that can be erased is not one; a field naming the person becomes an opaque id and the chain is sealed again" },

  { id: "data-export", noExport: "it is the export itself, removed when it expires", by: "head", how: "erase", holds: "the copy of their data they asked for, while it waits to be fetched", models: ["TenantExport"] },

  // ---- services --------------------------------------------------------------------------------------------------
  {
    id: "memory", export: "their own memory archive: what is remembered, observations and summaries", by: "memory-gate", how: "erase",
    holds: "their own memory archive (Hindsight bank), the cleanup's themes, conflicts, map and state of it, their memory pause, and that they were told their own key was refused",
    services: ["memory-gate", "memory-map", "hindsight", "hindsight-relay", "hindsight-loopback"], backup: ["hindsight", "compose:hindsight-data"], volumes: ["hindsight-data"], state: ["memory-cleanup", "memory-pause", "themes", "conflicts", "map", "marks", "state.json", "digest.json", "own-key-told.json"],
  },
  // `desktops` is the directory of their open desktops' documents and `drafts` (`draft.json`) of what was saved in one and not copied back; no backup holds either (`coding-data.mjs`, `BACKUP_LEFT_OUT`).
  { id: "files", export: "their workspace files, their trash and what was saved in a desktop and not copied back; not the home of their sandbox runs, which may hold keys a run used, nor what an open desktop holds in memory", by: "workspace", how: "erase", holds: "their workspace files and their trash, the home of their sandbox runs, the documents of their open desktops and the drafts of what was saved in one; runs in progress are stopped and desktops closed", services: ["workspace"], backup: ["workspace"], state: ["meta.json", "desktops", "drafts", "draft.json"] },
  { id: "sandbox-logs", export: "the addresses their sandbox runs reached", by: "workspace", how: "erase", holds: "which addresses their sandbox runs reached (the egress proxy's logs and socket)", services: ["sandbox-egress"], state: ["sandbox-egress"] },
  { id: "artifacts", export: "the artifacts they published, with their answers", by: "artifacts", how: "pass-on", holds: "artifacts they published (those shared with others stay, the owner's), their name in others' readers, their opening times", services: ["artifacts", "planning"], backup: ["artifacts"], state: ["artifact.json", "artifacts-pushed.json", "manifest.json"] },
  { id: "pages", export: "their saved drafts and documents, with earlier versions", by: "pages", how: "erase", holds: "saved drafts and documents", services: ["pages"], backup: ["svc-state"], state: ["pages.json"] },
  { id: "projects", export: "the pages of their projects with their history; of a page others wrote too, only the lines they added", by: "projects", how: "pass-on", byAddress: true, holds: "the pages of their projects (shared projects stay, the author of their versions an opaque id), their frame for new ones, proposals", services: ["projects"], backup: ["svc-state"], state: ["repos", "proposals", "removed", "pass.json"] },
  { id: "skills", export: "their library: skills, rules and machine notes", by: "skills", how: "erase", byAddress: true, holds: "their library (skills, rules, machine notes) in every version, the learner's notes of their conversations; team skills they wrote stay, the author an opaque id", services: ["skills"], backup: ["skills"], state: ["skills", "learner.json", "learner.log.jsonl", "sources.json"] },
  { id: "watches", export: "their watched addresses and alerts", by: "watch", how: "erase", holds: "their watched addresses and alerts", services: ["watch"], backup: ["svc-state"], state: ["watch.json"] },
  { id: "plans", export: "the plans they started", by: "planning", how: "erase", holds: "the plans they started, with where each went and what was made there, and the questions still out for them; a project's board as read for a plan, in memory; which linked tracker items their connector showed while a plan was filed, in the head's memory for five minutes", collections: ["veraplans"], services: ["planning", "api"] },
  { id: "questions", export: "the questions waiting for them", by: "escalation", how: "erase", holds: "questions, password requests and handoffs waiting for them, their notices, which signed-out connectors they were told of", services: ["escalation"], backup: ["svc-state"], state: ["sign-ins.json", "by-profile", "current.json", "handoff.lock", "screen-fit", "state.json", "artifacts-pushed.json"] },
  { id: "code-reports", noExport: "kept in memory for minutes; what was answered is in their chats", by: "code-reader", how: "erase", holds: "the findings of their recent research on the code, in memory", services: ["code-reader"] },
  { id: "research-allowance", noExport: "a count of the last hour, held in memory", by: "websearch", how: "erase", byAddress: true, holds: "how much of the hour's research allowance they used, in memory", services: ["websearch"] },
  { id: "delegated-work", export: "the cards they delegated and their preferences", by: "code", how: "erase", byAddress: true, holds: "cards they delegated to Vera Code, their runners, their linked sessions and preferences", services: ["code"], backup: ["svc-state"], state: ["board.json"] },

  // ---- the Settings service: the tenant file, the accounts and browsers it manages -------------------------------
  { id: "browsers", export: "the names of their browser profiles; not the cookies and sign-ins inside them, which are keys", by: "settings", how: "erase", byAddress: true, holds: "their browser profiles: cookies and sessions of every site they signed in to; running browsers are stopped", services: ["settings", "browser-broker", "browser-live", "docker-guard", "docker-guard-lazy"], backup: ["browser:*"], state: ["browser-profiles.json", "lock.json"] },
  {
    id: "linked-accounts", export: "which accounts they linked, by name or address; no token, password or key", by: "settings", how: "erase", byAddress: true,
    holds: "their WhatsApp, Telegram and Google accounts, their Claude or ChatGPT plans, their own model API keys and a token file the team Google server keeps under their address, their GitHub sign-in and their account on the repository links they made, signed out and revoked at the provider where it offers that",
    services: ["openwa", "telegram-mcp", "telegram-gate", "telegram-login", "gws-accounts", "subscription-proxy"],
    volumes: ["openwa-data", "telegram-data"],
    backup: ["compose:openwa-data", "compose:telegram-data", "data/gws-accounts", "data/subscription-proxy", "credentials"],
    collections: ["veragithubaccounts", "veragithubflows"],
    state: ["own-keys.json"],
  },
  { id: "connectors", export: "their own connectors and agents and the names of their keys; no value of a key", by: "settings", how: "erase", byAddress: true, holds: "their own connectors, agents and machine keys, with their credentials", backup: ["credentials", "credentials-shared"], state: ["secret-index.sealed", "account-preferences.json", "google-client-uploads.json"] },
  { id: "roster", export: "their roles, model grants and push routing in the tenant file", by: "settings", how: "erase", byAddress: true, holds: "their entries in the tenant file: roles, push routing, model grants, key grants, delegations", services: [], backup: ["tenant", "config"] },
  { id: "config-history", noExport: "earlier versions of the configuration hold everybody's entries", by: "settings", how: "keep", holds: "earlier versions of the configuration, which still hold their entries", why: "every administrator's undo and record of changes stays; an undo that would give their access back is refused", backup: ["tenant"], collections: ["verasettings", "verasettingsrevisions", "verasettingsfiles"], state: ["checkout.json"] },
  { id: "records", noExport: "the audit record of the installation's changes, which names others", by: "settings", how: "pseudonymise", byAddress: true, holds: "the Settings audit trail and jobs, and the secrets broker's ledger and audit chain", services: ["secrets-broker"], backup: ["state"], why: "an audit record stays usable; a field naming the person becomes an opaque id", state: ["settings", "audit.jsonl", "jobs", "backups.json", "connector-checks.json", "connector-pending.json", "secret-reads.json", "broker", "leases.json"] },

  { id: "sealing-keys", noExport: "a key, not anything they wrote; what it seals is left out of the export too", by: "settings", how: "erase", byAddress: true, holds: "the key their own secrets are sealed with, and the addresses and account ids it is known by", backup: ["config"] },

  // ---- dropped by their own service once the account is gone --------------------------------------------------------
  { id: "scheduled-notices", noExport: "ids of the notices already sent, nothing they wrote", by: "self:routine-notify", how: "erase", holds: "which runs of theirs were already announced (ids only)", services: ["routine-notify"] },
  { id: "usage-alerts", noExport: "which alerts were already sent, nothing they wrote", by: "self:budget-guard", how: "erase", holds: "which usage alerts were already sent, and account windows", services: ["budget-guard"], state: ["alerts.json", "sign-ins.json", "windows.json", "usage-windows.json"] },

  // ---- what stays --------------------------------------------------------------------------------------------------
  {
    id: "sign-ins-in-flight", noExport: "hashes of unfinished sign-ins, which name nobody", by: "none", how: "keep", holds: "the connect service of a hosted Vera: hashes of the sign-ins not yet finished, under a random number", why: "it holds no token and names nobody, and an entry is dropped within ten minutes of its sign-in's start", services: ["connect"], state: ["connect-flows.json"],
  },
  { id: "repository-copies", noExport: "the content of the linked repositories, nobody's in particular", by: "none", how: "keep", holds: "read-only copies of the repositories projects link", why: "they are the repositories' content, nobody's in particular; the reader drops a copy no project links", services: ["code-reader"], volumes: ["code-reader-copies"], state: ["meta.json"] },
  { id: "shared-memory", export: "what they added to the shared memory", exportBy: "memory-gate", by: "none", how: "keep", holds: "what they added to the shared memory", why: "the installation's knowledge stays; it carries only the account id, which names nobody once the account is gone" },
  { id: "backups", noExport: "one encrypted file of everything, everybody's included", by: "none", how: "keep", holds: "copies of all of the above", why: "a backup is one encrypted file and is not rewritten; it is gone when it expires or is deleted" },
  { id: "logs", noExport: "service logs of the installation, which name others and are not sorted by person", by: "none", how: "keep", holds: "service and proxy logs naming accounts, the browser gate's decision log, how long browser calls took (tool names and milliseconds, nobody named), the handoff log, the usage guard's own log and the hosts a project's checks reached or were refused", why: "logs are not rewritten; container logs rotate away", services: ["proxy", "head-switch", "api", "api-next", "self-monitor", "activator", "websearch", "sandbox-egress"], volumes: ["proxy-data", "proxy-config"], backup: ["compose:proxy-data", "compose:proxy-config"], state: ["handoff.log", "browser-decisions.jsonl", "browser-challenges.jsonl", "browser-times.jsonl", "update.log", "registries.log", "registries.deny.log"] },
  { id: "outside", noExport: "held by the outside services, which are asked for it there", by: "none", how: "keep", holds: "what reached outside services: messages sent, tracker cards, conversations sent to model providers, what the team Google server keeps of a sign-in, encrypted and by token (and a token file of another Google account than their address)", why: "it is theirs or those services' to remove", services: ["gws"], backup: ["data/gws"] },
  { id: "their-machines", noExport: "already on their own machine", by: "none", how: "keep", holds: "copies of skills, memory and connectors on machines they paired", why: "the machine is theirs; its key is revoked and nothing more reaches it" },
  {
    id: "plumbing", noExport: "the installation's own configuration and working files", by: "none", how: "keep",
    holds: "the installation's own configuration and working files: who set up a team channel or a sync is an account id there; what remembers erased accounts holds opaque ids and fingerprints; the wrapped keys the vault seals with and their wrapping keys (`vault-keys/`), of which a person's own go with them (`sealing-keys`)",
    why: "it is the installation's, and an account id or a fingerprint names nobody once the account is gone",
    models: ["Role", "AccessRole", "AgentCategory", "Banner", "AgentChannel", "ChannelScope", "ResponseScope", "MCPName", "ResourceLock", "OpenIDRefreshFlight", "SkillSyncCredential", "SkillSyncStatus", "SlackInstallGeneration", "SlackRoute", "SlackWorkspace", "TenantErasure", "TenantOutsideKeys"],
    collections: ["tenanterasedaccounts", "tenanterasurelocks", "tenantexportlocks", "keyv", "librechatCredentialMetadata", "__transaction_test__"],
    services: ["docker-guard-sandbox", "docker-guard-settings", "docker-guard-monitor", "self-monitor"],
    state: ["state.json", "artifacts-operator.token", "erased-accounts.json", "erased-entries.json", "held-addresses.json", "erasure-kept.json", "research-relay-spend.json", "agents.json", "audit.key", "broker.key", "browser-gate.key", "sandbox-egress.key", "sandbox-jobs.key", "ask", "code-check.key", "keyring.json", "credentials.json", "compose.env", "config.json", "maintenance", "model-catalog.json", "model-tests.json", "outside-digests.json", "preflight-", "self-monitor", "status.json", "tool-costs.json", "tool-watch", "tool-watch.json", "tool-words.cases.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"],
  },
];

const unique = (values) => [...new Set(values)];

/** The stores a person is told of, by who erases them. */
export const storesOf = (by) => STORES.filter((store) => store.by === by).map((store) => store.id);

/**
 * The services the head asks, in the order it asks them: planning before escalation, which removes the questions planning closes; the Settings
 * service last, since what it changes restarts the head and services.
 */
export const ERASURE_SERVICES = ["planning", "escalation", "code", "workspace", "artifacts", "pages", "watch", "projects", "skills", "code-reader", "websearch", "memory-gate", "settings"];

export const covered = (field) => unique(STORES.flatMap((store) => store[field] ?? []));

/** Who writes a store's part of a person's export. */
export const exporterOf = (store) => store.exportBy ?? store.by;

/**
 * Where the head asks each service for its part of a person's export (`TENANT_EXPORT`, written by `render-env.mjs`): `services` are the ones this tenant
 * runs, `stores` what each of them and the head give, `withheld` the stores the export says it leaves out.
 * @returns {{ services: Record<string, string>, stores: Record<string, string[]>, withheld: string[] }}
 */
export function exportTargets(tenant) {
  const stores = {};
  for (const store of STORES.filter((each) => each.export)) (stores[exporterOf(store)] ??= []).push(store.id);
  const running = erasureTargets(tenant).services;
  const services = Object.fromEntries(Object.keys(stores).filter((name) => running[name]).map((name) => [name, `${running[name].slice(0, -ERASE_PATH.length)}${EXPORT_PATH}`]));
  return { services, stores, withheld: STORES.filter((store) => store.noExport).map((store) => store.id) };
}

/**
 * Where the head asks each service of `ERASURE_SERVICES` this tenant runs (`TENANT_ERASURE`, written by `render-env.mjs`). A service the tenant does not run
 * has no address: the Settings service then says whether it left files behind. `accessEnded` is where the head says that a person's access has ended
 * (`ACCESS_ENDED_PATH`), to each service that has something of theirs running then: the workspace's open desktops.
 * @returns {{ services: Record<string, string>, stores: Record<string, string[]>, byAddress: string[], accessEnded?: string[] }}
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
    planning: features.planning ? server("planning") : null,
    escalation: features.escalation ? loopback(8321) : null,
    code: features.code ? loopback(tenant.code?.port ?? DEFAULT_CODE_PORT) : null,
    workspace: features.workspace ? server("workspace") : null,
    artifacts: features.artifacts ? loopback(artifactsPortFor(tenant) ?? DEFAULT_ARTIFACTS_PORT) : null,
    pages: features.pages ? server("pages") : null,
    watch: features.watch ? server("watch") : null,
    projects: features.projects ? server("projects") : null,
    skills: features.skills && tenant.skills ? loopback(tenant.skills.port) : null,
    "code-reader": features.codeReader ? loopback(tenant.codeReader?.port ?? DEFAULT_CODE_READER_PORT) : null,
    // The web search service holds people only where it relays the code reader's research.
    websearch: features.codeReader ? loopback(8320) : null,
    "memory-gate": features.memory ? loopback(MEMORY_GATE_PORT) : null,
    settings: features.settings ? `${settingsUrlFor(tenant)}${ERASE_PATH}` : null,
  };
  return {
    services: Object.fromEntries(ERASURE_SERVICES.filter((name) => addresses[name]).map((name) => [name, addresses[name]])),
    stores: Object.fromEntries(["head", ...ERASURE_SERVICES].map((by) => [by, storesOf(by)])),
    byAddress: STORES.filter((store) => store.byAddress).map((store) => store.id),
    ...(tenant.features?.desktop && addresses.workspace ? { accessEnded: [`${addresses.workspace}/access-ended`] } : {}),
  };
}
