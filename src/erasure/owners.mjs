// Whose the records of the host's stores are: the table beside the erasure registry (`registry.mjs`), for every store that is not the head's
// database. The head's own collections are classified the same way in `apps/librechat/config/record-owners.js`.
//
//   PERSON        one person's: `field` names them, `holds` says how.
//   SHARED        one person's, read by others through what `grant` says.
//   TEAM          what a team owns. Nothing yet.
//   INSTALLATION  the installation's own, nobody's.
//
// `holds`: `string` (the account id), `email` (an address: the account id is looked up where it is needed, and an address nobody holds any more
// is nobody, never the owner), `name` (the account id in a file or directory name), `key` (`userKeyOf`, the account id as a library or bank name)
// or `memory` (kept in the running service alone). `of` is the registry's store, `files` what of its `state` the entry answers for
// (`registry.test.mjs` fails on a store or a state file missing here). A record of a `field` store that names nobody belongs to nobody: it is
// refused where it is written, and one an earlier release wrote is taken in at its service's start (`unowned.mjs`).

export const PERSON = {
  artifacts: { of: "artifacts", field: "userId", holds: "string", files: ["artifact.json", "manifest.json"], why: "a page they published; `share` lets others read it" },
  "artifact-pushes": { of: "artifacts", field: "userIds", holds: "string", files: ["artifacts-pushed.json"], why: "whom an artifact was pushed to" },
  pages: { of: "pages", field: "userId", holds: "string", files: ["pages.json"], why: "their drafts and documents" },
  watches: { of: "watches", field: "userId", holds: "string", files: ["watch.json"], why: "an address they watch" },
  gates: { of: "questions", field: "userId", holds: "string", files: ["by-profile", "state.json", "artifacts-pushed.json"], why: "a question waiting for them, and the record of its push" },
  notices: { of: "questions", field: "userId", holds: "string", files: [], why: "something to tell them, not pushed yet" },
  handoffs: { of: "questions", field: "userId", holds: "string", files: ["current.json", "handoff.lock", "screen-fit"], why: "a browser screen held for them" },
  "password-requests": { of: "questions", field: "userId", holds: "memory", files: [], why: "a password asked of them" },
  "sign-in-notes": { of: "questions", field: "told", holds: "name", files: ["sign-ins.json"], why: "which signed-out connectors they were told of" },
  subscriptions: { of: "devices", field: "userId", holds: "string", files: ["subscriptions.json", "presence.json", "closed-tags.json", "sent-tags", "close-requests", "librechat-vapid.json"], why: "a device of theirs, whether it is in front of them, and what was closed on it; the signing key beside them is the installation's" },
  "workspace-files": { of: "files", field: "directory", holds: "name", files: ["meta.json", "desktops", "drafts", "draft.json"], why: "`people/u-<id>`, their files, trash, run home and desktop documents; `drafts/u-<id>`, what they saved in a desktop and did not copy back" },
  "sandbox-egress": { of: "sandbox-logs", field: "directory", holds: "name", files: ["sandbox-egress"], why: "their socket and what their runs reached" },
  plans: { of: "plans", field: "by", holds: "string", files: [], why: "a plan they started" },
  "code-cards": { of: "delegated-work", field: "person", holds: "email", files: ["board.json"], why: "a card they delegated, with its claim, runner and questions" },
  "code-reports": { of: "code-reports", field: "userId", holds: "memory", files: [], why: "findings of their research" },
  "research-allowance": { of: "research-allowance", field: "userId", holds: "memory", files: [], why: "what of the hour's allowance they used" },
  skills: { of: "skills", field: "directory", holds: "key", files: ["skills", "learner.json", "learner.log.jsonl", "sources.json"], why: "`people/<key>/`, their library, the learner's notes of their chats and when a repository they imported was last read" },
  memory: { of: "memory", field: "bank", holds: "key", files: ["memory-cleanup", "memory-pause", "themes", "conflicts", "map", "marks", "state.json", "digest.json", "own-key-told.json"], why: "their bank and what the cleanup keeps of it; the group's bank is the installation's" },
  "browser-profiles": { of: "browsers", field: "owner", holds: "email", files: ["browser-profiles.json", "lock.json"], why: "a profile made in Settings; a mounted one is its server's `owner` in the tenant file, and one of the box's own the installation's" },
  "own-keys": { of: "linked-accounts", field: "key", holds: "string", files: ["own-keys.json"], why: "their own model keys; GitHub sign-ins are in the head's database" },
  "sealing-keys": { of: "sealing-keys", field: "names", holds: "string", files: [], why: "the key their own secrets are sealed with, known by their account id and addresses; the installation's is nobody's" },
  "own-connectors": { of: "connectors", field: "owner", holds: "email", files: ["secret-index.sealed", "account-preferences.json", "google-client-uploads.json"], why: "their connectors, agents, machine keys and linked accounts, by address in the tenant file; one with no owner is the installation's" },
  roster: { of: "roster", field: "members", holds: "email", files: [], why: "their entries in the tenant file" },
  "scheduled-notices": { of: "scheduled-notices", field: "file", holds: "name", files: [], why: "`routine-notify.<id>.json`" },
  "usage-alerts": { of: "usage-alerts", field: "key", holds: "name", files: ["alerts.json", "sign-ins.json", "windows.json", "usage-windows.json"], why: "which alerts went about their window or account" },
};

export const SHARED = {
  plans: { of: "plans", field: "by", holds: "string", grant: "the ACL of its project (`project`)", why: "whoever reads the project reads the plan, `by` alone changes it" },
  artifacts: { of: "artifacts", field: "userId", holds: "string", grant: "`share` in the manifest: people of the installation or everyone", why: "the readers open it read only" },
  projects: { of: "projects", field: "user", holds: "string", grant: "ACL `project` of the head's `chatprojects`", files: ["repos", "proposals", "removed", "pass.json"], why: "the pages of a chat project are its record's, the person's frame their own" },
};

export const TEAM = {};

/** By store of the registry: why its records are nobody's. `files` as above. */
export const INSTALLATION = {
  "config-history": { files: ["checkout.json"], why: "the history of the configuration" },
  records: { files: ["settings", "audit.jsonl", "jobs", "backups.json", "connector-checks.json", "connector-pending.json", "secret-reads.json", "broker", "leases.json"], why: "audit, jobs and the broker's ledger: an entry names who acted, and nobody owns the record" },
  "sign-ins-in-flight": { files: ["connect-flows.json"], why: "it names nobody" },
  "repository-copies": { files: ["meta.json"], why: "copies of repositories" },
  "shared-memory": { files: [], why: "the installation's knowledge" },
  backups: { files: [], why: "one encrypted file of everything" },
  logs: { files: ["handoff.log", "browser-decisions.jsonl", "browser-challenges.jsonl", "browser-times.jsonl", "update.log", "registries.log", "registries.deny.log"], why: "logs name accounts and are not records of theirs" },
  outside: { files: [], why: "it is at outside services" },
  "their-machines": { files: [], why: "it is on machines of theirs" },
  plumbing: {
    files: ["state.json", "artifacts-operator.token", "erased-accounts.json", "erased-entries.json", "held-addresses.json", "erasure-kept.json", "research-relay-spend.json", "agents.json", "audit.key", "broker.key", "browser-gate.key", "sandbox-egress.key", "sandbox-jobs.key", "ask", "code-check.key", "keyring.json", "credentials.json", "compose.env", "config.json", "maintenance", "model-catalog.json", "model-tests.json", "outside-digests.json", "preflight-", "rekey.json", "self-monitor", "status.json", "tool-costs.json", "tool-watch", "tool-watch.json", "tool-words.cases.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"],
    why: "configuration and working files of the installation",
  },
};
