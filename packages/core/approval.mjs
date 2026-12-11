// How a person's assignments ask for approval (LOR-1120): omp's own choices, set by the person, bounded by their role.
//
// omp asks before a tool call by its approval mode (`tools.approvalMode`), lets a person say which shell commands always ask or are always allowed
// (`bash.patterns`) and which folders always ask (`tools.restrictedFolders`). Those four are what a person sets here, in omp's own words:
//
//   mode               always-ask-cached  asks before every file read, write and command, and can remember a file or a folder for the rest of the assignment
//                      always-ask         reads go through; every write and every command asks
//                      write              reads and writes go through; every command asks
//                      yolo               nothing asks but what the lists below name
//   ask                shell commands that always ask, in every mode (omp's `bash.patterns`, approval `prompt`)
//   allow              shell commands that never ask, in every mode but where `ask` also names them (`approval: allow`)
//   restrictedFolders  folders where every call asks, in every mode
//
// What is not theirs, whatever they choose: no push but the run's own branch, no credential path, no eval, browser, computer or debug
// (`packages/harness-local/run-guards.mjs`); those are the run's guards, not an approval, and nothing here reaches them.
//
// The role bounds the choice (`capabilities.mjs`, `accessOf().approval`): `maxMode` is the most permissive mode a person of the role may pick, and `allowPatterns: false`
// takes the always-allowed commands away. A person's saved choice that is looser than their role allows is cut to it when a run starts (`effectiveApproval`), so lowering a role's
// cap applies to the next assignment without anyone saving anything. Pure: no I/O, no import of the tenant schema (the schema imports this file).

import { accessOf } from "./capabilities.mjs";

/** omp's approval modes, by how much each lets through without asking, least first. */
export const APPROVAL_MODES = Object.freeze(["always-ask-cached", "always-ask", "write", "yolo"]);

/** The mode a person who never chose one starts from, and the least permissive way to read the rest: nothing asks beyond the lists. */
export const DEFAULT_MODE = "yolo";

/** Commands that ask by default: what changes something outside the assignment's branch or the machine it runs on. A person's own list replaces it, and the role cap does not touch it. */
export const DEFAULT_ASK = Object.freeze([
  "gh pr merge*",
  "gh release *",
  "gh repo delete*",
  "npm publish*",
  "pnpm publish*",
  "yarn publish*",
  "cargo publish*",
  "docker push*",
  "kubectl *",
  "helm *",
  "terraform apply*",
  "terraform destroy*",
  "wrangler deploy*",
  "wrangler publish*",
  "vercel deploy*",
  "vercel --prod*",
  "assistant up*",
  "sudo *",
  "systemctl *",
  "ssh *",
  "scp *",
  "kill *",
  "pkill *",
  "killall *",
]);

export const MAX_PATTERNS = 40;
export const MAX_FOLDERS = 20;
export const MAX_ENTRY_CHARS = 300;

const FIELDS = Object.freeze(["mode", "ask", "allow", "restrictedFolders"]);

/** @typedef {{ mode: string, ask: string[], allow: string[], restrictedFolders: string[] }} Approval */
/** @typedef {{ maxMode: string | null, allowPatterns: boolean }} ApprovalCap */

const rankOf = (mode) => APPROVAL_MODES.indexOf(mode);

/** Whether `mode` is more permissive than `cap` (a null cap holds nothing back). */
export const exceedsCap = (mode, cap) => cap.maxMode !== null && rankOf(mode) > rankOf(cap.maxMode);

/** The mode a person gets: theirs, or the cap when theirs is looser than the cap allows. */
export const clampMode = (mode, cap) => (exceedsCap(mode, cap) ? cap.maxMode : mode);

/** The role's bound for `who`: administrators and the installation's owner hold none. */
export function approvalCapOf(tenant, who) {
  return accessOf(tenant, who).approval;
}

// omp reads a pattern trimmed and with its whitespace collapsed; a pattern is a glob whose only wildcard is `*`.
const tidy = (text) => text.trim().replace(/\s+/gu, " ");
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * One list of text entries as a person typed it: trimmed, collapsed, no duplicates. Returns `{ value }` or `{ problem }` naming what is wrong, in words a person reads.
 * @param {unknown} raw
 * @param {{ label: string, max: number, collapse: boolean }} spec
 */
function entries(raw, { label, max, collapse }) {
  if (!Array.isArray(raw)) return { problem: `${label} is a list` };
  const seen = new Set();
  const value = [];
  for (const item of raw) {
    if (typeof item !== "string") return { problem: `${label} holds text only` };
    const text = collapse ? tidy(item) : item.trim();
    if (text === "") continue;
    if (text.length > MAX_ENTRY_CHARS) return { problem: `an entry of ${label} is longer than ${MAX_ENTRY_CHARS} characters` };
    if (CONTROL.test(text)) return { problem: `an entry of ${label} has a line break or another control character` };
    if (!seen.has(text)) {
      seen.add(text);
      value.push(text);
    }
  }
  if (value.length > max) return { problem: `${label} has more than ${max} entries` };
  return { value };
}

const SPECS = {
  ask: { label: "the commands that always ask", max: MAX_PATTERNS, collapse: true },
  allow: { label: "the commands that never ask", max: MAX_PATTERNS, collapse: true },
  restrictedFolders: { label: "the folders that always ask", max: MAX_FOLDERS, collapse: false },
};

/**
 * What a person saved, as the service stores it: only the fields they set (an unset one is the installation's default), each field checked. `null` clears a field back to the default.
 * `{ value: {...stored} }`, or `{ problem }` with the first thing wrong. Never reads the cap: that is `checkAgainstCap`'s.
 * @param {unknown} raw
 */
export function parseApproval(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problem: "say what to change: mode, ask, allow or restrictedFolders" };
  for (const key of Object.keys(raw)) if (!FIELDS.includes(key)) return { problem: `${key} is not a setting of approvals` };
  const value = {};
  for (const key of FIELDS) {
    if (!Object.hasOwn(raw, key)) continue;
    const field = raw[key];
    if (field === null) {
      value[key] = null;
    } else if (key === "mode") {
      if (!APPROVAL_MODES.includes(field)) return { problem: `mode is one of ${APPROVAL_MODES.join(", ")}` };
      value.mode = field;
    } else {
      const parsed = entries(field, SPECS[key]);
      if (parsed.problem) return { problem: parsed.problem };
      value[key] = parsed.value;
    }
  }
  if (Object.keys(value).length === 0) return { problem: "say what to change: mode, ask, allow or restrictedFolders" };
  return { value };
}

/** Why a change is not the person's to make under their role's cap, or null. `change` is a `parseApproval` value. */
export function checkAgainstCap(change, cap) {
  if (typeof change.mode === "string" && exceedsCap(change.mode, cap)) return `your role allows ${cap.maxMode} at most`;
  if (!cap.allowPatterns && Array.isArray(change.allow) && change.allow.length > 0) return "your role does not let you name commands that never ask";
  return null;
}

/** The installation's default as the tenant file says it (`dispatch.approval`), whole. */
export function defaultApproval(tenant) {
  const given = tenant?.dispatch?.approval ?? {};
  return {
    mode: given.mode ?? DEFAULT_MODE,
    ask: [...(given.ask ?? DEFAULT_ASK)],
    allow: [...(given.allow ?? [])],
    restrictedFolders: [...(given.restrictedFolders ?? [])],
  };
}

/** What a person's saved fields make of the default: theirs where they set one, the default's where they did not. */
export function chosenApproval(tenant, stored) {
  const base = defaultApproval(tenant);
  const own = stored !== null && typeof stored === "object" ? stored : {};
  const out = { ...base };
  for (const key of FIELDS) if (own[key] !== undefined && own[key] !== null) out[key] = Array.isArray(own[key]) ? [...own[key]] : own[key];
  return out;
}

/**
 * What a run is started with for `who`: their choice (or the installation's default), cut to what their role allows. `limited` says which part the cap cut, for a screen to say so.
 * @param {unknown} tenant
 * @param {string | { email?: string }} who
 * @param {Partial<Approval> | null} [stored]
 * @returns {{ effective: Approval, chosen: Approval, cap: ApprovalCap, limited: { mode: boolean, allow: boolean } }}
 */
export function effectiveApproval(tenant, who, stored = null) {
  const cap = approvalCapOf(tenant, who);
  const chosen = chosenApproval(tenant, stored);
  const mode = clampMode(chosen.mode, cap);
  const allow = cap.allowPatterns ? chosen.allow : [];
  return {
    effective: { ...chosen, mode, allow },
    chosen,
    cap,
    limited: { mode: mode !== chosen.mode, allow: allow.length !== chosen.allow.length },
  };
}

/**
 * omp's `bash.patterns` for a person's lists: the ones that ask first, then the ones that never do, because omp takes the first rule that matches and a command named by both asks.
 * @param {Pick<Approval, "ask" | "allow">} approval
 */
export const bashPatterns = ({ ask, allow }) => [...ask.map((match) => ({ match, approval: "prompt" })), ...allow.map((match) => ({ match, approval: "allow" }))];

const looseness = (cap) => (cap.maxMode === null ? APPROVAL_MODES.length : rankOf(cap.maxMode));

/**
 * What a change to the roles loosens for anyone that the actor does not hold themself: for every person a role (before or after) or the owner names, and a person in no role, a bound
 * that is looser after than before and looser than the actor's own. A person who may manage users cannot hand out a freer approval than theirs (`settings.mjs` refuses it, as it does a capability).
 * @returns {string[]} what would be given: `approval mode yolo`, `approval commands that never ask`
 */
export function capsLoosenedBeyond(before, after, actorEmail) {
  const people = new Set(["", "nobody-in-particular@example.invalid"]);
  for (const tenant of [before, after]) {
    for (const role of tenant.roles ?? []) for (const email of role.members ?? []) people.add(email);
    if (tenant.access?.owner) people.add(tenant.access.owner);
  }
  const mine = approvalCapOf(before, actorEmail);
  const beyond = new Set();
  for (const email of people) {
    const was = approvalCapOf(before, email);
    const now = approvalCapOf(after, email);
    if (looseness(now) > looseness(was) && looseness(now) > looseness(mine)) beyond.add(`approval mode ${now.maxMode ?? "yolo"}`);
    if (now.allowPatterns && !was.allowPatterns && !mine.allowPatterns) beyond.add("approval commands that never ask");
  }
  return [...beyond];
}
