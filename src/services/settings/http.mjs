// The Settings service's HTTP surface. Loopback, the bearer the head holds (`SETTINGS_API_KEY`; two account routes also take a host service's own, below), and on every
// request the signed identity of the person (`x-vera-identity`, src/secrets/identity.mjs): the bearer says the caller
// is the head, the identity says on whose behalf, and the capability check in `settings.mjs` says whether that person may.
// Neither is enough alone, and neither comes from the body.
//
//   GET    /health                       liveness, no secrets, no auth
//   GET    /v1/face                      { style, looks }: how the faces are drawn and what each voice wears, for any signed-in person
//   GET    /v1/initiative                { on, everyMinutes }: whether Vera's own rounds are on and how often she looks, for any signed-in person
//   GET    /v1/initiative/sources        { voices }: what Vera's check asks each voice's connectors, for the signed-in person (`initiative-sources.mjs`)
//   POST   /v1/initiative/reads          { voice, tools } -> { reads }: of the tools listed, those a round may call (same file)
//   POST   /v1/agents/tools              { tools } -> { servers }: of the connector tools listed, what a person's own agent may use at each level (`agent-connectors.mjs`)
//   POST   /v1/agents/call               { server, tool, args, readOnly, level } -> { allowed }: whether an agent at that level may make this call (same file)
//   GET    /v1/state                     revision, configuration, credentials (set / not set), recent jobs, the caller's capabilities
//   GET    /v1/file?path=prompts/...md   the text of a prompt or a legal page, for the editor
//   GET    /v1/image?path=brand/...      { path, exists, type, base64 } a picture of the tenant's brand folder, for a voice's avatar
//   GET    /v1/tools                     per server, its tools and their eager-budget cost (read only)
//   GET    /v1/schema                    the tenant JSON Schema with label, help, group, restart class and `editable` per field
//   GET    /v1/sign-in                   { owner } and, for the owner of an installation with company sign-in, { redirectUri, clientId, secretSet }; needs settings.read
//   POST   /v1/sign-in/test              { clientId?, clientSecret?, allowedDomains? } starts a test of the sign-in (`sign-in.mjs`): { id, url, binding }; the owner alone
//   GET    /v1/sign-in/test/:id          { status: "waiting" | "done", result? } of a test the caller started
//   POST   /v1/sign-in/callback          { state, code?, error?, iss?, binding } the provider's answer as the head received it: the bearer alone, no identity, since the binding is what ties it to the browser that started the test
//   POST   /v1/changes                   { ops, files, credentials, expectedRevision, note }
//   GET    /v1/storage                   who may change where the files are kept, what of the key is saved (the id masked), and how many files each store holds
//   POST   /v1/code/linear               { clientId, clientSecret, webhookSecret } the keys of Vera's app in Linear: the installation and its three sealed credentials (`code-setup.mjs`); an administrator (settings.write, credentials.write, users.manage), as the three below
//   POST   /v1/code/github-app           { appId, privateKey } the runs' GitHub App, tried on GitHub first
//   POST   /v1/code/projects/:id/token   { value } a project's delivery token, tried on its repositories first
//   POST   /v1/code/voices               { voices } which voices get Vera Code's tools in chat: writes or removes the `code` server and its bearer
//   POST   /v1/storage/test              { kind, bucket, region, endpoint, account, container, auth, accessKeyId?, secretAccessKey?, connectionString? } writes, reads, deletes and asks without a credential; the owner's
//   PUT    /v1/credentials/:ref          { value }       set or replace one credential
//   DELETE /v1/credentials/:ref                          remove one credential and its entry in the configuration
//   POST   /v1/undo                      { commit, expectedRevision }
//   GET    /v1/history[?limit&skip]      the versions, newest first
//   GET    /v1/history/:id               one version with its patch
//   GET    /v1/audit[?limit&before]      the audit trail and whether its chain holds
//   GET    /v1/jobs, /v1/jobs/:id        applying a change; POST /v1/jobs/:id/retry runs a failed one again
//   GET    /v1/connections               the caller's own connectors (servers whose `owner` is them), the installation's connectors they sign in to with their own account, their own browsers, and the part of the configuration the wizards address them by; needs no capability
//   POST   /v1/connections/changes       { ops, credentials, expectedRevision, note } adds, edits or removes the caller's own connectors: the service stamps `owner` and mounts the connector on the caller's voices, and judges the change by what it did to the file
//   POST   /v1/connections/undo          { commit, expectedRevision } takes back a change the caller made that way
//   POST   /v1/connections/checks/:name  { ok, tools?, asks?, code?, reason?, call? } the last check of a connector, as the head's check route posts it: recorded for whoever manages it, accepted and not recorded for a person who only signs in to it
//   GET    /v1/connections/jobs/:id      the apply job of the caller's own change, without the output of its steps
//   GET    /v1/connections/browsers      the caller's own browser profiles (an administrator's too), without `settings.read`
//   GET    /v1/machine/connectors?machineId=  the connectors the caller's machine receives: the servers they reach and one of their voices mounts, with those voices (and the client each works for) and what each says of the connector's tools; needs no capability (the head's relay asks it)
//   GET    /v1/outside/connectors        the connectors an app outside Vera may be served as the caller (no database connector), in the shape above; needs no capability (the head asks it)
//   POST   /v1/outside/levels            { tools: [{ connector, name, annotations?, args?, digest?, description?, inputs? }] } -> { levels }: each tool's level of access from outside, the call's when `args` is given; needs no capability
//   GET    /v1/machine/secrets?machineId=  the keys the caller's machine may read: [{ name, kind, note, path }], never a value; needs no capability, the grant on each key is the rule (the head's relay asks it)
//   GET    /v1/secrets                   the keys machines may read: name, note, kind, path, owner, what holds the value, the machines granted, whether a value is set and when it was last read; never a value; needs settings.read
//   PUT    /v1/secrets/:name             { value, machineId?, note?, kind?, path? } seals a value (201 for a new name, which the caller owns and which is granted to `machineId`); needs secrets.write
//   POST   /v1/secrets/:name/read        { machineId, owner } what older clients call: the same as the lease below, answered with the lease's id and end beside the value
//   POST   /v1/machine/secrets/:name/approve  { machineId, owner } the person's yes to a key that asks first, as the head's question got it: one lease for that machine
//   POST   /v1/machine/secrets/:name/lease  { machineId, owner, ttlSec? } a short lease on the key from the secrets broker, which judges the grant, with the value it hands back: { name, kind, type, path, value, lease: { id, expiresAt } }. Settings opens no sealed value to give it on; every attempt is an audit entry (`secret.read`)
//   POST   /v1/machine/leases/:id/release   { machineId, owner } the machine gives the lease back when its command ended: { released }
//   GET    /v1/leases?state=             the leases the broker holds, for the Settings area: who holds which key and until when, never a value; a lease on another person's personal key is not shown; needs settings.read
//   POST   /v1/leases/:id/revoke         ends a lease, wherever it is held; needs secrets.write
//   GET    /v1/access?secret=&person=&since=&limit=  who held which key and when (the Access views), never a value: rows, and counts per key and per person. Whoever reads settings sees every key they may see; anyone else, their own rows only
//   GET    /v1/lease-approvals?state=    the approvals a person gave for a key that asks first (a standing one: one key, one host or repository, 30 days): theirs, and for whoever reads settings those on keys they may see
//   POST   /v1/lease-approvals/:id/withdraw  takes one back and ends the leases lent under it, so the next lease asks; its giver may, and whoever holds secrets.write for a key they may see
//   GET    /v1/browsers                  the browser profiles the caller may manage, or `enabled: false` with the reason
//   POST   /v1/browsers                  { name, purpose?, owner? } makes an empty profile (201), for `owner` (a person of the installation; `settings.write`'s to name, else the caller)
//   DELETE /v1/browsers/:name            removes a profile this service made, with its data; 409 for one a mount names or the operator's, or one a person is in
//   PATCH  /v1/browsers/:name            { label?, purpose?, owner?, voices? } a display name (at most 60 characters; "" takes it back; the id never changes and nothing restarts), the line saying what the profile is for, who has it (`settings.write`) and which voices use it. The Connections page edits through this route too
//   POST   /v1/browsers/:name/accounts/confirm  { host, account? } a site the person says they are signed in to, kept as a note
//   POST   /v1/browsers/:name/cookies/preview   { text } what an import would do, counts only
//   POST   /v1/browsers/:name/cookies    { text } puts a cookie export into the profile: counts back, never a value
//   GET    /v1/accounts/model?job=  and  GET /v1/accounts/route?service=&model=  ALSO for the host services that do a job for one person (`SERVICE_CALLERS`: websearch, skills, projects, the memory gate), each with ITS OWN bearer, which opens these two routes and nothing else, and an identity signed for its audience (the head's for `websearch`, forwarded as it came; the service's own for the owner of the record a background job is about): which model that person runs the service's job on (`job` is the service's, whatever the query says) and which of their accounts (`account` is ignored under that bearer)
//   GET    /v1/logos/connector/:name     the picture of a connector (the icon its server declares, else its host's favicon), or 404: the page draws a letter mark
//   GET    /v1/logos/site/:profile/:host the picture of one of the sites a browser profile is signed in to (its own favicon), or 404; bytes, not JSON, served inert
//   POST   /v1/connectors/test           { url, key? }, { catalog, key? } or { server } does the address (a catalog entry's, or a saved connector's with its saved key) answer like an MCP server; a saved connector's outcome is kept as its last check
//   GET    /v1/connectors/catalog        { entries } the catalog of supported connectors, each with the names of the connectors that are exactly it (`added`); needs connectors.add_supported
//   GET    /v1/connectors/catalog/:id/logo  the product's own logo of a catalog entry (an image, served inert), or 404
//   POST   /v1/people/end-access         { email } the file's half of ending a person's access (the head's route `POST /api/tenant/people/end-access` asks it once the person is locked out): the address leaves every role and the inbox senders, as one change of kind `access` made as the caller (`users.manage`; never the owner, oneself, or someone who holds more); `{ unchanged: true }` when the file no longer lists them
//   POST   /v1/guests/event              { action: "invite" | "extend" | "end", email, days?, scope?, expiresAt?, by? } a guest the head made, extended or ended, as one History entry made as the caller (the head's `/api/tenant/guests` routes tell it); needs sharing.guests or users.manage
//   POST   /v1/people/change-address     { email, newEmail, dryRun?, vouched? } the file's half of changing a person's address (the head's route `POST /api/tenant/people/change-address` asks it, then gives the person's account the new address): every slot the file keys the person by (owner, roles' members, voices' and servers' owners, inbox senders, model grants, secrets) and the browser profile records move in one change of kind `access` made as the caller (`users.manage`; the owner's address only by an administrator, anyone else's only by someone who holds as much); refused (409) for an address the file already names or one it does not; answers the change and `userIds`, the head accounts the file ties to the person; `{ unchanged: true }` once the file has moved; with `dryRun: true` it judges and writes nothing (`{ dryRun: true, unchanged, userIds }`)
//   POST   /v1/connectors/discover       { url, key?, header?, scheme? } what is at the address: { ok, host, checks, auth, server, tools, proposal, logo }; needs connectors.add_custom
//   POST   /v1/connectors/proposal       { tools: [{ name, readOnly }] } what each tool would do by default: { proposal: { [name]: "free" | "asks" } }; needs connectors.add_custom
//   POST   /v1/connectors/:name/classify { readTools, expectedRevision } sets which tools of a custom connector just added run freely, once; a change like any other
//   POST   /v1/connectors/:name/seen     somebody looked at the tools a connector changed: they are known from now on, and stop asking
//   POST   /v1/connectors/:name/accept   { tools: { name: digest } } tools whose description or inputs changed are given to apps outside again, in the form shown
//   POST   /v1/connectors/:name/check    { ok, tools?, asks?, code?, reason?, call? } records the last check of a connector (the head's own check route posts it)
//   POST   /v1/models/test               { provider, model? } or { kind, baseURL?, model, key } one tiny completion to a provider (a saved one with its stored key, or a draft with the key typed) and the models it lists
//   POST   /v1/models/refresh            { provider? } reads the model list of every provider that has one (or of one) now: per provider ok, how many it listed, the model ids new and gone, and the catalog
//   POST   /v1/models/plan               { service: "claude" | "codex" } the models a plan offers, read from the subscription proxy before any provider exists: { service, ok, models: [{ id, label? }] } or { service, ok: false, code, models: [] }; read only
//   POST   /v1/models/catalog            { action: "hide" | "show" | "seen", provider, models: [id] } what an administrator does with the models nobody enabled; answers the catalog
//
//
//   GET    /v1/linked-accounts           the WhatsApp and Telegram accounts of the caller (state read from the server, what they may do with each), and with `settings.read` every other person's too, read only with their owner; what the caller may add and the state of the Telegram application
//   POST   /v1/linked-accounts/accounts  { kind: "whatsapp" | "telegram" } adds the caller's own account (their server, mounted on their voices): { account, job }; needs connectors.add_supported
//   DELETE /v1/linked-accounts/accounts/:server  signs the caller's own account out, deletes its session and takes its server out of the configuration: { removed, job }. Another person's is "not found"
//   PUT    /v1/linked-accounts/telegram/key  { apiId, apiHash } the installation's Telegram application: written where the render reads it, the service started with it; needs settings.write and credentials.write
//   POST   /v1/linked-accounts/flows     { kind: "whatsapp", method: "qr" | "code", phone?, replace? } or { kind: "telegram", replace? } starts the link of the caller's own account: { flow }
//   GET    /v1/linked-accounts/flows/:id { flow }: the QR code or pairing code (WhatsApp), or the step Telegram is at; the caller's own link only
//   POST   /v1/linked-accounts/flows/:id/input  { field: "phone" | "code" | "password", value } the Telegram step's answer, written to the sign-in's stdin and forgotten: { flow }
//   DELETE /v1/linked-accounts/flows/:id cancels the link: { flow }
//
//   GET    /v1/google-accounts           the Google accounts this installation hosts (which answer), the next free port and whether there are browsers to sign in on, or `enabled: false`
//   PUT    /v1/google-accounts/client    { server, file } the Google OAuth client file of an account about to be added, sealed by the vault: { saved, clientFile }, never the text
//   DELETE /v1/google-accounts/client/:server  takes that file back, when no account uses it
//   POST   /v1/google-accounts/sign-ins  { server, profile? } starts the Google sign-in of a hosted account: { flow } with Google's link (and the browser profile whose screen it is done on)
//   GET    /v1/google-accounts/sign-ins/:id  { flow }; reading it looks at the sign-in browser's tabs for Google's redirect and hands it to the account; the caller's own sign-in only
//   POST   /v1/google-accounts/sign-ins/:id/address  { address } the address the person's own browser ended on, handed to the account the same way: { flow }
//   DELETE /v1/google-accounts/sign-ins/:id  cancels the sign-in: { flow }
//
//   GET    /v1/accounts                  the Claude and ChatGPT accounts of the caller (everyone's for an administrator), the proxy's state and each account's windows
//   POST   /v1/accounts/sign-in          { service } starts the caller's sign-in: { state, url, expiresIn }; 409 while another person's is open
//   POST   /v1/accounts/sign-in/complete { state, redirectUrl } hands the address the person pasted back to the proxy: { status: "wait" | "ok" | "error", error? }
//   GET    /v1/accounts/sign-in?state=   { status, error?, accountId? }: ok only once the account is the caller's
//   DELETE /v1/accounts/sign-in?state=   closes the caller's open sign-in
//   DELETE /v1/accounts/:id              removes an account (id URL-encoded): the caller's own, or anyone's for an administrator
//   POST   /v1/accounts/sign-in/confirm  { state, choice: "move" | "share" | "keep" } answers a sign-in that ended in `confirm` (the account is held by someone else)
//   PUT    /v1/accounts/:id/access       { name?, grants: [{ who, models }] } an administrator names the account and says who uses it, each person (email), role (`role:<name>`) or service (`service:<id>`) with every model (`["*"]`) or a subset of model ids
//   GET    /v1/accounts/choices[?person=]  { person, role, proxy, groups, voices, chosen }: the model picker of the caller, one group per account or key they may use, the model each voice on a plan or with a choice of theirs answers them with, and which of those they chose; an administrator may name a person to read theirs
//   GET    /v1/accounts/jobs            { proxy, models, chatProvider, jobs }: the caller's own list of every kind of work (`accounts.jobs`): the model, the reason a job stopped or is paused, their choice and what they may choose
//   PUT    /v1/accounts/jobs            { job, ref } sets the caller's own model for one job, `ref: null` goes back to automatic; a model they may not use is refused (403); answers the list
//   GET    /v1/accounts/model?job=&chat=&own=&kept=&account=&not=&talking=1&route=1&background=1  { job, ref, source, route? } or { job, ref: null, reason, resetsAt? }: the model that job of the caller's runs on (`resolveModel`, `providers/model-jobs.mjs`); `job` is an id of `modelJobs` (the caller's stored choice for it goes first), `chat` the model their conversation runs on, `own` the model of its voice (on a key it needs no grant), `kept` the model Vera picked for this chat, `account` the one picked with it, `not` (repeatable) a model that may not be picked, whichever provider serves it; `talking=1` a chat with the voice the job names; `route=1` adds, for a plan, what `route` answers for it; with `background=1` a job whose plan is nearly used up answers `window`
//   POST   /v1/accounts/models           { jobs: [{ job, chat?, own?, kept?, account?, talking?, route? }] } -> { answers }: `model` for each, in one question for a turn; a job naming no `chat` after a `talking` one takes the model that voice was answered
//   GET    /v1/accounts/next?service=    { service, accountId, accountLabel, reason, windows }: the account the caller's next turn on that service spends
//                                        own read per turn, never forwarded to a browser)
//   GET    /v1/accounts/route?service=&model=&account=&only=1&background=1  { service, autoSwitch, accounts: [{ id, prefix }], waiting? }: the accounts a turn may spend FOR THAT MODEL, in order (the one named first; one only when the person turned the switch off; with `only=1`, the named one or none); with `background=1` none above the window limit, and `waiting: { resetsAt }` when that leaves none; the head's own read, per turn
//   GET    /v1/accounts/preferences      { preferences: { claude, codex } } each { autoSwitch, account }: the caller's own, switching to another account when one reaches its limit
//   PUT    /v1/accounts/preferences      { service, autoSwitch?, account? } sets the caller's own; an account the caller does not hold is refused (404)
//   POST   /v1/accounts/keys             { provider, key } the caller's own API key of a provider, tried with one small call and kept sealed: { provider }; 422 `own_key_<why>` when the provider refuses it
//   DELETE /v1/accounts/keys/:provider   removes the caller's own key of that provider
//   GET    /v1/accounts/own-key?provider=  { provider, own: false } | { provider, own: true, key } | { provider, own: true, off: true, reason }: what a call of the caller's on that provider spends. The raw key, so a closed list of askers: the head's model client (an identity signed for `own-key` alone, never the `settings` one it signs for a browser's calls) and the host services of `SERVICE_CALLERS`, each with its own bearer and identity
//   A person account (an identity signed for `own-keys`, `outside`) reaches `GET /v1/accounts` (their keys and the vendors alone), `POST /v1/accounts/keys` and `DELETE /v1/accounts/keys/:provider`, and nothing else.
//   GET    /v1/accounts/own-key-holders  { holders: [{ userId, providers }] }: who keeps a key of their own, as ids only. The head's bearer alone, no identity: the head asks at its start, to note the people its record has lost
//
// A request body is JSON of at most 4 MB and is never logged (the log line holds the method, the path and the status); a response is never cached.
import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { ChangeError } from "./changes.mjs";
import { StoreError } from "./store.mjs";

const MAX_BODY = 4 * 1024 * 1024;

/**
 * The host services that reach a project's linked repositories, each with its own bearer and the identity the head signed for it, forwarded as
 * it came: the code reader (which alone is given tokens; to the planning service's question it lists them too) and the projects service (whose
 * tool lists them with their last commit).
 */
export const REPOSITORY_CALLERS = Object.freeze([
  { aud: "code-read", lists: ["code-read", "planning"], credential: "CODE_READER_API_KEY", token: true },
  { aud: "projects", lists: ["projects"], credential: "PROJECTS_API_KEY", token: false },
]);
/** The audience of the identity the head signs to read a person's own key for its model client (`ownKey.ts`). */
const OWN_KEY_AUDIENCE = "own-key";
/** What the head signs for a person account's browser: their own keys, which is all of this service they reach. */
const OUTSIDE_AUDIENCE = "own-keys";
const LINK = /^[A-Za-z0-9_-]{8,40}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/;

/**
 * The host services that do a model job for one person and ask what it may run on: whose bearer each presents (`aud`), the credential that
 * bearer is, the one job it may ask the model of, the audiences of the identities it forwards as the head signed them, and the key of its own
 * for work nobody is waiting for. The web search service has none: a research it pays for was asked by a person, in the code reader or a plan.
 */
export const SERVICE_CALLERS = Object.freeze([
  { aud: "websearch", accepts: ["websearch", "code-read", "planning"], credential: "WEBSEARCH_API_KEY", job: "research" },
  { aud: "skills", accepts: ["skills"], signer: "skills", credential: "SKILLS_API_KEY", job: "skills" },
  { aud: "projects", accepts: ["projects"], signer: "projects", credential: "PROJECTS_API_KEY", job: "skills" },
  // The memory gate asks for the work on one person's archive; its bearer is the key the head presents to it, which no tenant file declares (`gate-key.mjs`).
  // `outsiders`: it works on a person account's archive too, and reads the key of their own that pays for it; no model or account of the installation's.
  { aud: "memory", accepts: ["memory"], signer: "memory", credential: "MEMORY_GATE_KEY", job: "memory", outsiders: true },
]);
const ID = /^[0-9a-zA-Z-]{7,64}$/;
const REF = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SECRET = /^[a-z][a-z0-9-]{0,62}$/;
const LEASE = /^ls_[0-9a-f]{24}$/;
const APPROVAL = /^ap_[0-9a-f]{24}$/;
const PROFILE = /^[a-z][a-z0-9-]{1,31}$/;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CODE_PROJECT = /^[a-z0-9][a-z0-9-]{0,40}$/;
const CATALOG_ID = /^[a-z][a-z0-9-]{1,30}$/;
const SITE_HOST = /^[a-z0-9.-]{4,253}$/;
const FLOW_ID = /^[0-9a-f]{24}$/;

class HttpError extends Error {
  constructor(status, message, code = "invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sameSecret(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req) {
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) throw new HttpError(415, "send application/json", "unsupported");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "the request is too large", "too_large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new HttpError(400, "the body is not a JSON object");
  }
}

/**
 * The headers an uploaded picture is answered with, so that a browser that is ever handed these bytes by this route
 * (the JSON's `base64`, decoded and shown) treats them as an inert image: never sniffed into another type, and under a policy
 * that loads nothing and runs nothing (an SVG shown by an `<img>` is inert anyway; opened as a page it gets this too).
 * `path` was judged by `imageFile` before the answer, so its last segment is plain characters.
 */
const IMAGE_HEADERS = (path) => ({
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "content-disposition": `inline; filename="${String(path ?? "").split("/").at(-1).replace(/[^A-Za-z0-9._-]/g, "_")}"`,
});

/** A logo is answered as it is meant to be shown: through an `<img>`, never sniffed into another type, under a policy that loads and runs nothing. */
const LOGO_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "content-disposition": 'inline; filename="logo"',
  "cache-control": "private, max-age=300",
};

/** How many files the head holds in each store, as it says with a request that can change where they are kept (`x-vera-files`), or null. */
function readFileCounts(header) {
  if (typeof header !== "string") return null;
  try {
    const counts = JSON.parse(header);
    return ["local", "s3", "azure_blob"].every((key) => Number.isSafeInteger(counts?.[key]) && counts[key] >= 0) ? counts : null;
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   settings: ReturnType<import("./settings.mjs").createSettings>,
 *   accounts?: ReturnType<import("./accounts.mjs").createAccounts>,
 *   backups?: ReturnType<import("./backups.mjs").createBackups>,
 *   updates?: ReturnType<import("./updates.mjs").createUpdates>,
 *   health?: ReturnType<import("./health.mjs").createHealth>,
 *   bearer: () => string,
 *   serviceKey?: (credential: string) => string,
 *   linkedAccounts?: ReturnType<import("./linked-accounts.mjs").createLinkedAccounts>,
 *   googleAccounts?: ReturnType<import("./google-accounts.mjs").createGoogleAccounts>,
 *   identify: (headers: Record<string, unknown>, aud?: string) => { ok: true, caller: { email: string, userId?: string } } | { ok: false, status: number, reason: string },
 *   log?: (line: object) => void,
 * }} options
 */
export function createServer({ settings, accounts, linkedAccounts, googleAccounts, backups, updates, health, github, repositories, githubTracker, bearer, serviceKey = () => "", identify, erase, log = () => {} }) {
  /**
   * What another service asks of the repositories: the list of a project, and for the code reader a token. Everything else it might ask
   * is not its to ask, and answers as a wrong key does.
   */
  async function repositoryCall(req, url, service) {
    const forwarded = identify(req.headers, req.method === "GET" ? service.lists : service.aud);
    if (!forwarded.ok) throw new HttpError(forwarded.status, forwarded.reason, forwarded.status === 401 ? "unauthorized" : "forbidden");
    // Such a call is a chat's: one whose identity names no project reaches none, whatever the argument says.
    if (!forwarded.caller.project) throw new HttpError(404, "not found", "not_found");
    if (req.method === "GET" && url.pathname === "/v1/repositories") return { who: forwarded.caller.email, body: await repositories.list(forwarded.caller, url.searchParams.get("project")) };
    const id = url.pathname.split("/")[3];
    const { project } = await readJson(req);
    return { who: forwarded.caller.email, body: await repositories.token(forwarded.caller, id, String(project ?? "")) };
  }
  /** What a call of the caller's on `provider` spends (`own-keys.mjs`, `read`). */
  const ownKeyOf = async (caller, provider) => (accounts?.keys ? accounts.keys.read(caller, provider ?? "") : { provider: provider ?? "", own: false });
  return createHttpServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    let status = 500;
    let who = null;
    let signedBy = null;
    const send = (code, body, extra = {}) => {
      status = code;
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(text), ...extra });
      res.end(text);
    };
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
      // A person being erased, by the signed erasure identity alone (`../../erasure/route.mjs`): no key of this service opens it.
      if (erase && (await erase(req, res))) {
        status = res.statusCode;
        return;
      }
      if (!url.pathname.startsWith("/v1/")) throw new HttpError(404, "not found", "not_found");

      const auth = String(req.headers.authorization ?? "");
      const key = bearer();
      const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!key || !given || !sameSecret(given, key)) {
        const tokenRoute = req.method === "POST" && /^\/v1\/repositories\/[A-Za-z0-9_-]{8,40}\/token$/.test(url.pathname);
        const listRoute = req.method === "GET" && url.pathname === "/v1/repositories";
        const reading = repositories !== undefined && given && (tokenRoute || listRoute) ? REPOSITORY_CALLERS.find((entry) => { const own = serviceKey(entry.credential); return own !== "" && sameSecret(given, own) && (listRoute || entry.token); }) : undefined;
        if (reading) {
          const answered = await repositoryCall(req, url, reading);
          who = answered.who;
          return send(200, answered.body);
        }
        // A host service's own bearer opens two reads, the model of its job and the accounts that pay for it, and only for an identity the head
        // signed for that service or for a call it forwards, or one signed with that job's own key: any other is refused here.
        const jobRoute = req.method === "GET" && accounts !== undefined && (url.pathname === "/v1/accounts/model" || url.pathname === "/v1/accounts/route" || url.pathname === "/v1/accounts/own-key");
        const service = jobRoute && given ? SERVICE_CALLERS.find((entry) => { const own = serviceKey(entry.credential); return own !== "" && sameSecret(given, own); }) : undefined;
        if (service) {
          const forwarded = identify(req.headers, service.accepts, service.signer ? ["head", service.signer] : ["head"], service.outsiders === true && url.pathname === "/v1/accounts/own-key");
          if (!forwarded.ok) throw new HttpError(forwarded.status, forwarded.reason, forwarded.status === 401 ? "unauthorized" : "forbidden");
          who = forwarded.caller.email ?? null;
          signedBy = forwarded.caller.via ?? null;
          const query = url.searchParams;
          const background = query.get("background") === "1";
          if (url.pathname === "/v1/accounts/own-key") return send(200, await ownKeyOf(forwarded.caller, query.get("provider")));
          if (url.pathname === "/v1/accounts/route") return send(200, await accounts.route(forwarded.caller, query.get("service"), { model: query.get("model") ?? undefined, background }));
          return send(200, await accounts.model(forwarded.caller, service.job, { own: query.get("own") ?? undefined, chat: query.get("chat") ?? undefined, background }));
        }
        throw new HttpError(401, "the key is wrong", "unauthorized");
      }
      if (req.method === "POST" && url.pathname === "/v1/sign-in/callback") return send(200, await settings.signIn.finish(await readJson(req)));
      // GitHub's redirects, as the head received them: the bearer alone, since the binding is what ties each to the browser that started it.
      if (github !== undefined && req.method === "POST" && url.pathname === "/v1/github/callback") return send(200, await github.finishSignIn(await readJson(req)));
      if (github !== undefined && req.method === "POST" && url.pathname === "/v1/github/app/callback") return send(200, await github.finishApp(await readJson(req)));
      if (req.method === "GET" && url.pathname === "/v1/accounts/own-key-holders") return send(200, { holders: accounts?.keys ? await accounts.keys.holders() : [] });
      // The head's model client alone reads a key under the head's bearer: the identity it signs for that question opens it, and no other.
      if (accounts !== undefined && req.method === "GET" && url.pathname === "/v1/accounts/own-key") {
        const spender = identify(req.headers, OWN_KEY_AUDIENCE, ["head"], true);
        if (!spender.ok) throw new HttpError(spender.status, spender.reason, spender.status === 401 ? "unauthorized" : "forbidden");
        who = spender.caller.email ?? null;
        return send(200, await ownKeyOf(spender.caller, url.searchParams.get("provider")));
      }
      // A person account: their own keys of the product's vendors, listed, added (which tries them) and removed. Every other route refuses them.
      const keyRoute = accounts?.keys !== undefined && accounts.keys !== null && /^\/v1\/accounts(\/keys(\/[^/]+)?)?$/.test(url.pathname);
      const person = keyRoute ? identify(req.headers, OUTSIDE_AUDIENCE, ["head"], true) : null;
      if (person?.ok && person.caller.outside) {
        who = person.caller.address;
        const seg = url.pathname.split("/").slice(2);
        if (seg.length === 1 && req.method === "GET") return send(200, { proxy: { state: "off" }, services: [], accounts: [], keys: await accounts.keys.own(person.caller) });
        if (seg.length === 2 && req.method === "POST") return send(200, await accounts.keys.add(person.caller, await readJson(req)));
        if (seg.length === 3 && req.method === "DELETE") return send(200, await accounts.keys.remove(person.caller, seg[2]));
        throw new HttpError(404, "not found", "not_found");
      }
      const identity = identify(req.headers);
      if (!identity.ok) throw new HttpError(identity.status, identity.reason, identity.status === 401 ? "unauthorized" : "forbidden");
      const fileCounts = readFileCounts(req.headers["x-vera-files"]);
      const caller = fileCounts ? { ...identity.caller, fileCounts } : identity.caller;
      who = caller.email ?? null;
      const seg = url.pathname.split("/").slice(2); // after /v1

      if (req.method === "GET" && seg[0] === "logos") {
        let logo = null;
        if (seg[1] === "connector" && seg.length === 3 && SERVER_NAME.test(seg[2])) logo = await settings.connectorLogo(caller, seg[2]);
        else if (seg[1] === "site" && seg.length === 4 && PROFILE.test(seg[2]) && SITE_HOST.test(seg[3])) logo = await settings.browsers.logo(caller, seg[2], seg[3]);
        if (logo === null) throw new HttpError(404, "no logo", "not_found");
        status = 200;
        res.writeHead(200, { ...LOGO_HEADERS, "content-type": logo.type, "content-length": logo.bytes.length });
        return res.end(logo.bytes);
      }
      if (req.method === "GET" && seg[0] === "state" && seg.length === 1) return send(200, await settings.state(caller));
      if (req.method === "GET" && seg[0] === "schema" && seg.length === 1) return send(200, await settings.schema(caller));
      if (req.method === "GET" && seg[0] === "face" && seg.length === 1) return send(200, await settings.face());
      if (req.method === "GET" && seg[0] === "initiative" && seg.length === 1) return send(200, await settings.initiative());
      if (req.method === "GET" && seg[0] === "initiative" && seg.length === 2 && seg[1] === "sources") return send(200, await settings.initiativeProbes(caller));
      if (req.method === "POST" && seg[0] === "initiative" && seg.length === 2 && seg[1] === "reads") return send(200, await settings.initiativeToolReads(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "agents" && seg.length === 2 && seg[1] === "tools") return send(200, await settings.agentConnectors(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "agents" && seg.length === 2 && seg[1] === "call") return send(200, await settings.agentCall(caller, await readJson(req)));
      if (req.method === "GET" && seg[0] === "tools" && seg.length === 1) return send(200, await settings.tools(caller));
      if (seg[0] === "sign-in") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.signIn.view(caller));
        if (req.method === "POST" && seg.length === 2 && seg[1] === "test") return send(200, await settings.signIn.start(caller, await readJson(req)));
        if (req.method === "GET" && seg.length === 3 && seg[1] === "test" && ID.test(seg[2])) return send(200, await settings.signIn.result(caller, seg[2]));
      }
      if (req.method === "GET" && seg[0] === "file" && seg.length === 1) return send(200, await settings.textFile(caller, url.searchParams.get("path")));
      if (req.method === "GET" && seg[0] === "image" && seg.length === 1) return send(200, await settings.imageFile(caller, url.searchParams.get("path")), IMAGE_HEADERS(url.searchParams.get("path")));
      if (req.method === "POST" && seg[0] === "changes" && seg.length === 1) return send(200, await settings.change(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "undo" && seg.length === 1) return send(200, await settings.undo(caller, await readJson(req)));
      // Where the files are kept, and the test of a bucket or container before it is saved (`storage.mjs`, the owner's to run).
      if (seg[0] === "storage") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.storage.view(caller));
        if (req.method === "POST" && seg.length === 2 && seg[1] === "test") return send(200, await settings.storage.test(caller, await readJson(req)));
      }

      if (seg[0] === "credentials" && seg.length === 2) {
        if (!REF.test(seg[1])) throw new HttpError(400, "that is not a credential name");
        if (req.method === "PUT") {
          const { value, expectedRevision } = await readJson(req);
          return send(200, await settings.change(caller, { credentials: [{ ref: seg[1], action: "set", value }], expectedRevision }));
        }
        if (req.method === "DELETE") {
          const cur = await settings.state(caller);
          if (!Object.hasOwn(cur.config.credentials ?? {}, seg[1])) throw new HttpError(404, "there is no such credential", "not_found");
          return send(200, await settings.change(caller, { ops: [{ op: "unset", path: ["credentials", seg[1]] }], credentials: [{ ref: seg[1], action: "remove" }], expectedRevision: cur.revision }));
        }
      }

      if (req.method === "GET" && seg[0] === "history") {
        if (seg.length === 1) return send(200, await settings.history(caller, { limit: Number(url.searchParams.get("limit") ?? 30), skip: Number(url.searchParams.get("skip") ?? 0) }));
        if (seg.length === 2 && ID.test(seg[1])) return send(200, await settings.diff(caller, seg[1]));
      }
      if (req.method === "GET" && seg[0] === "audit" && seg.length === 1) return send(200, await settings.audit(caller, { limit: Math.min(200, Number(url.searchParams.get("limit") ?? 50)), before: url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined }));
      if (seg[0] === "jobs") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.jobs(caller));
        if (req.method === "GET" && seg.length === 2 && ID.test(seg[1])) return send(200, await settings.job(caller, seg[1]));
        if (req.method === "POST" && seg.length === 3 && seg[2] === "retry" && ID.test(seg[1])) return send(200, await settings.retry(caller, seg[1]));
      }
      // What a connected machine of the person receives of the installation's connectors (`machine-connectors.mjs`).
      if (req.method === "GET" && seg[0] === "machine" && seg.length === 2 && seg[1] === "connectors") return send(200, await settings.machineConnectors.list(caller, url.searchParams.get("machineId")));
      // What an app outside Vera may be served of the person's connectors, and the level of each of their tools (`machine-connectors.mjs`).
      if (req.method === "GET" && seg[0] === "outside" && seg.length === 2 && seg[1] === "connectors") return send(200, await settings.machineConnectors.listOutside(caller));
      if (req.method === "POST" && seg[0] === "outside" && seg.length === 2 && seg[1] === "levels") return send(200, await settings.machineConnectors.levels(caller, (await readJson(req)).tools));
      // The keys a connected machine reads (`secrets.mjs`). The grant on each key decides a read; a name is plain text in the path, never a value.
      if (req.method === "GET" && seg[0] === "machine" && seg.length === 2 && seg[1] === "secrets") return send(200, await settings.secrets.listFor(caller, url.searchParams.get("machineId")));
      if (seg[0] === "secrets") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.secrets.list(caller));
        if (seg.length >= 2 && !SECRET.test(seg[1])) throw new HttpError(400, "that is not a secret name");
        if (req.method === "PUT" && seg.length === 2) {
          const answer = await settings.secrets.put(caller, seg[1], await readJson(req));
          return send(answer.created ? 201 : 200, answer);
        }
        if (req.method === "POST" && seg.length === 3 && seg[2] === "read") return send(200, await settings.secrets.read(caller, seg[1], await readJson(req)));
      }
      // The leases a machine holds, and the Settings area's view of every lease (`secrets.mjs`, the broker's own routes are `src/services/secrets-broker/http.mjs`).
      if (req.method === "POST" && seg[0] === "machine" && seg.length === 4 && seg[1] === "secrets" && SECRET.test(seg[2]) && seg[3] === "lease") return send(200, await settings.secrets.lease(caller, seg[2], await readJson(req)));
      if (req.method === "POST" && seg[0] === "machine" && seg.length === 4 && seg[1] === "secrets" && SECRET.test(seg[2]) && seg[3] === "approve") return send(200, await settings.secrets.approve(caller, seg[2], await readJson(req)));
      if (req.method === "POST" && seg[0] === "machine" && seg.length === 4 && seg[1] === "leases" && LEASE.test(seg[2]) && seg[3] === "release") return send(200, await settings.secrets.release(caller, seg[2], await readJson(req)));
      if (req.method === "GET" && seg[0] === "leases" && seg.length === 1) return send(200, await settings.secrets.leases(caller, { state: url.searchParams.get("state") ?? undefined }));
      if (req.method === "POST" && seg[0] === "leases" && seg.length === 3 && seg[2] === "revoke" && LEASE.test(seg[1])) return send(200, await settings.secrets.revokeLease(caller, seg[1]));
      // The Access views and the standing approvals (`secrets.mjs`): a person's own, and every key they may see for whoever reads settings.
      if (req.method === "GET" && seg[0] === "access" && seg.length === 1) {
        const q = url.searchParams;
        return send(200, await settings.secrets.access(caller, { ...(q.has("secret") ? { secret: q.get("secret") } : {}), ...(q.has("person") ? { person: q.get("person") } : {}), ...(q.has("since") ? { since: q.get("since") } : {}), ...(q.has("limit") ? { limit: Number(q.get("limit")) } : {}) }));
      }
      if (req.method === "GET" && seg[0] === "lease-approvals" && seg.length === 1) return send(200, await settings.secrets.approvals(caller, { state: url.searchParams.get("state") ?? undefined }));
      if (req.method === "POST" && seg[0] === "lease-approvals" && seg.length === 3 && seg[2] === "withdraw" && APPROVAL.test(seg[1])) return send(200, await settings.secrets.withdrawApproval(caller, seg[1]));
      // The Connections page, for any signed-in person: their own connectors and browsers, and the one change they make to them (`connections.mjs`).
      if (seg[0] === "connections") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.connections.view(caller));
        if (req.method === "POST" && seg.length === 2 && seg[1] === "changes") return send(200, await settings.connections.change(caller, await readJson(req)));
        if (req.method === "POST" && seg.length === 2 && seg[1] === "undo") return send(200, await settings.connections.undo(caller, await readJson(req)));
        if (req.method === "POST" && seg.length === 3 && seg[1] === "checks" && SERVER_NAME.test(seg[2])) return send(200, await settings.connections.check(caller, seg[2], await readJson(req)));
        if (req.method === "GET" && seg.length === 3 && seg[1] === "jobs" && ID.test(seg[2])) return send(200, await settings.connections.job(caller, seg[2]));
        if (req.method === "GET" && seg.length === 2 && seg[1] === "browsers") return send(200, await settings.connections.browsers(caller));
      }
      // A person's sign-in to the installation's GitHub App, what they may link with it, and the App's own making (`github-accounts.mjs`).
      if (github !== undefined && seg[0] === "github") {
        if (req.method === "GET" && seg.length === 1) return send(200, await github.status(caller));
        if (seg.length === 2 && seg[1] === "sign-in") {
          if (req.method === "POST") return send(200, await github.startSignIn(caller, await readJson(req)));
          if (req.method === "DELETE") return send(200, await github.signOut(caller));
        }
        if (seg.length === 2 && seg[1] === "app" && req.method === "POST") return send(200, await github.startApp(caller, await readJson(req)));
        // What a plan reads and writes on a tracker link, as its person (`github-tracker.mjs`).
        if (githubTracker !== undefined && seg.length === 2 && seg[1] === "tracker-call" && req.method === "POST") return send(200, await githubTracker(caller, await readJson(req)));
        if (repositories !== undefined && seg.length === 2 && req.method === "GET") {
          if (seg[1] === "choices") return send(200, await repositories.choices(caller));
          if (seg[1] === "boards") return send(200, await repositories.boards(caller));
          if (seg[1] === "tracker") return send(200, await repositories.tracker(caller, url.searchParams.get("id")));
          if (seg[1] === "work") return send(200, await repositories.work(caller, url.searchParams.get("id")));
        }
      }
      // A project's linked repositories, for its page (`repositories.mjs`). No token is given to the head.
      if (repositories !== undefined && seg[0] === "repositories") {
        if (seg.length === 1 && req.method === "GET") return send(200, await repositories.list(caller, url.searchParams.get("project")));
        if (seg.length === 1 && req.method === "POST") {
          const { project, repositoryId, branch, folder } = await readJson(req);
          return send(200, await repositories.link(caller, String(project ?? ""), { repositoryId, branch, folder }));
        }
        if (seg.length === 2 && seg[1] === "gone" && req.method === "POST") return send(200, await repositories.gone((await readJson(req)).project));
        if (seg.length === 2 && req.method === "DELETE" && LINK.test(seg[1]) && OBJECT_ID.test(url.searchParams.get("project") ?? "")) return send(200, await repositories.unlink(caller, url.searchParams.get("project"), seg[1]));
      }
      // What an administrator sets up of Vera Code (`code-setup.mjs`), and of the GitHub App, which needs no Vera Code.
      if (req.method === "POST" && seg[0] === "code") {
        if (seg.length === 2 && seg[1] === "linear") return send(200, await settings.codeSetup.linear(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "github-app") return send(200, await settings.codeSetup.githubApp(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "github-sign-in") return send(200, await settings.codeSetup.githubSignIn(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "reading") return send(200, await settings.codeSetup.reading(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "voices") return send(200, await settings.codeSetup.voices(caller, await readJson(req)));
        if (seg.length === 4 && seg[1] === "projects" && seg[3] === "token" && CODE_PROJECT.test(seg[2])) return send(200, await settings.codeSetup.projectToken(caller, seg[2], await readJson(req)));
      }
      if (seg[0] === "browsers") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.browsers.list(caller));
        if (req.method === "POST" && seg.length === 1) return send(201, await settings.browsers.create(caller, await readJson(req)));
        if (req.method === "DELETE" && seg.length === 2 && PROFILE.test(seg[1])) return send(200, await settings.browsers.remove(caller, seg[1]));
        if (req.method === "PATCH" && seg.length === 2 && PROFILE.test(seg[1])) return send(200, await settings.browsers.update(caller, seg[1], await readJson(req)));
        if (req.method === "POST" && seg.length === 3 && seg[2] === "cookies" && PROFILE.test(seg[1])) return send(200, await settings.browsers.importCookies(caller, seg[1], await readJson(req)));
        if (req.method === "POST" && seg.length === 3 && seg[2] === "accounts" && PROFILE.test(seg[1])) return send(200, await settings.browsers.refresh(caller, seg[1]));
        if (req.method === "POST" && seg.length === 4 && seg[2] === "accounts" && seg[3] === "confirm" && PROFILE.test(seg[1])) return send(200, await settings.browsers.confirm(caller, seg[1], await readJson(req)));
        if (req.method === "POST" && seg.length === 4 && seg[2] === "cookies" && seg[3] === "preview" && PROFILE.test(seg[1])) return send(200, await settings.browsers.preview(caller, seg[1], await readJson(req)));
      }
      if (req.method === "POST" && seg[0] === "connectors" && seg[1] === "test" && seg.length === 2) return send(200, await settings.testConnector(caller, await readJson(req)));
      // The catalog of supported connectors, the probe of one by its address, what its tools would do by default, the
      // classification of a custom connector's tools, and the last check of a connector (recorded by the head's own route only).
      if (seg[0] === "connectors" && seg[1] === "catalog") {
        if (req.method === "GET" && seg.length === 2) return send(200, await settings.connectorCatalogView(caller));
        if (req.method === "GET" && seg.length === 4 && seg[3] === "logo" && CATALOG_ID.test(seg[2])) {
          const logo = await settings.connectorCatalogLogo(caller, seg[2]);
          if (logo === null) throw new HttpError(404, "no logo", "not_found");
          status = 200;
          res.writeHead(200, { ...LOGO_HEADERS, "content-type": logo.type, "content-length": logo.bytes.length });
          return res.end(logo.bytes);
        }
      }
      if (req.method === "POST" && seg[0] === "people" && seg[1] === "end-access" && seg.length === 2) {
        const body = await readJson(req);
        const ended = await settings.endAccess(caller, body);
        // Their GitHub sign-in goes and the links they made pause. A look at GitHub would pause them anyway, so a failure here only logs.
        await repositories?.endPerson(body.email).catch((error) => log({ level: "warn", msg: "a removed person's repositories could not be paused", error: String(error.message).slice(0, 200) }));
        return send(200, ended);
      }
      if (req.method === "POST" && seg[0] === "guests" && seg[1] === "event" && seg.length === 2) return send(200, await settings.recordGuestEvent(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "people" && seg[1] === "change-address" && seg.length === 2) return send(200, await settings.changeAddress(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg[1] === "discover" && seg.length === 2) return send(200, await settings.discoverConnector(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg[1] === "proposal" && seg.length === 2) return send(200, await settings.proposeTools(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "classify" && SERVER_NAME.test(seg[1])) return send(200, await settings.classifyConnector(caller, seg[1], await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "check" && SERVER_NAME.test(seg[1])) return send(200, await settings.recordConnectorCheck(caller, seg[1], await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "seen" && SERVER_NAME.test(seg[1])) return send(200, await settings.markToolsSeen(caller, seg[1]));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "accept" && SERVER_NAME.test(seg[1])) return send(200, await settings.acceptTools(caller, seg[1], await readJson(req)));
      if (req.method === "POST" && seg[0] === "models" && seg[1] === "test" && seg.length === 2) return send(200, await settings.testModel(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "models" && seg[1] === "refresh" && seg.length === 2) return send(200, await settings.refreshModels(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "models" && seg[1] === "plan" && seg.length === 2) return send(200, await settings.listPlanModels(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "models" && seg[1] === "catalog" && seg.length === 2) return send(200, await settings.catalogAction(caller, await readJson(req)));
      // The owner's backup. Who may use it is decided in the module (the installation's owner alone).
      if (backups !== undefined && seg[0] === "backups") {
        if (seg.length === 1 && req.method === "GET") return send(200, await backups.state(caller));
        if (seg.length === 2 && seg[1] === "run" && req.method === "POST") return send(202, await backups.run(caller));
        if (seg.length === 2 && seg[1] === "settings" && req.method === "PUT") return send(200, await backups.settings(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "key" && req.method === "GET") return send(200, await backups.key(caller));
      }
      // What this installation runs, the newest release, and an update or a rollback started from here. Who may is decided in the module (whoever writes settings).
      if (updates !== undefined && seg[0] === "updates") {
        if (seg.length === 1 && req.method === "GET") return send(200, await updates.state(caller));
        if (seg.length === 2 && seg[1] === "check" && req.method === "POST") return send(200, await updates.check(caller));
        if (seg.length === 2 && seg[1] === "run" && req.method === "POST") return send(202, await updates.run(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "rollback" && req.method === "POST") return send(202, await updates.rollback(caller));
      }
      // The last result of the installation's own check.
      if (health !== undefined && req.method === "GET" && seg[0] === "health" && seg.length === 1) return send(200, await health.read(caller));
      if (linkedAccounts !== undefined && seg[0] === "linked-accounts") {
        if (seg.length === 1 && req.method === "GET") return send(200, await linkedAccounts.list(caller));
        if (seg[1] === "accounts") {
          if (seg.length === 2 && req.method === "POST") return send(200, await linkedAccounts.add(caller, await readJson(req)));
          if (seg.length === 3 && req.method === "DELETE" && SERVER_NAME.test(seg[2])) return send(200, await linkedAccounts.remove(caller, seg[2]));
        }
        if (seg.length === 3 && seg[1] === "telegram" && seg[2] === "key" && req.method === "PUT") return send(200, await linkedAccounts.saveKey(caller, await readJson(req)));
        if (seg[1] === "flows") {
          if (seg.length === 2 && req.method === "POST") return send(200, await linkedAccounts.start(caller, await readJson(req)));
          if (seg.length >= 3 && FLOW_ID.test(seg[2])) {
            if (seg.length === 3 && req.method === "GET") return send(200, await linkedAccounts.status(caller, seg[2]));
            if (seg.length === 3 && req.method === "DELETE") return send(200, await linkedAccounts.cancel(caller, seg[2]));
            if (seg.length === 4 && seg[3] === "input" && req.method === "POST") return send(200, await linkedAccounts.input(caller, seg[2], await readJson(req)));
          }
        }
      }
      // The Google accounts the install hosts. The server does the judging (`connectors.add_supported` and `credentials.write`, the caller's own flow).
      if (googleAccounts !== undefined && seg[0] === "google-accounts") {
        if (seg.length === 1 && req.method === "GET") return send(200, await googleAccounts.list(caller));
        if (seg.length === 2 && seg[1] === "client" && req.method === "PUT") return send(200, await googleAccounts.saveClient(caller, await readJson(req)));
        if (seg.length === 3 && seg[1] === "client" && req.method === "DELETE" && SERVER_NAME.test(seg[2])) return send(200, await googleAccounts.removeClient(caller, seg[2]));
        if (seg[1] === "sign-ins") {
          if (seg.length === 2 && req.method === "POST") return send(200, await googleAccounts.start(caller, await readJson(req)));
          if (seg.length >= 3 && FLOW_ID.test(seg[2])) {
            if (seg.length === 3 && req.method === "GET") return send(200, await googleAccounts.status(caller, seg[2]));
            if (seg.length === 3 && req.method === "DELETE") return send(200, await googleAccounts.cancel(caller, seg[2]));
            if (seg.length === 4 && seg[3] === "address" && req.method === "POST") return send(200, await googleAccounts.address(caller, seg[2], await readJson(req)));
          }
        }
      }
      if (accounts !== undefined && seg[0] === "accounts") {
        if (seg.length === 1 && req.method === "GET") return send(200, await accounts.list(caller));
        if (accounts.keys && seg[1] === "keys") {
          if (seg.length === 2 && req.method === "POST") return send(200, await accounts.keys.add(caller, await readJson(req)));
          if (seg.length === 3 && req.method === "DELETE") return send(200, await accounts.keys.remove(caller, seg[2]));
        }
        if (seg.length === 2 && req.method === "GET" && seg[1] === "route") return send(200, await accounts.route(caller, url.searchParams.get("service"), { model: url.searchParams.get("model") ?? undefined, account: url.searchParams.get("account") ?? undefined, only: url.searchParams.get("only") === "1", background: url.searchParams.get("background") === "1" }));
        if (seg.length === 2 && req.method === "GET" && seg[1] === "choices") return send(200, await accounts.choices(caller, { person: url.searchParams.get("person") ?? undefined }));
        if (seg.length === 2 && req.method === "GET" && seg[1] === "model") {
          const query = (name) => url.searchParams.get(name) ?? undefined;
          return send(200, await accounts.model(caller, url.searchParams.get("job"), { chat: query("chat"), own: query("own"), kept: query("kept"), account: query("account"), exclude: url.searchParams.getAll("not"), talking: query("talking") === "1", withRoute: query("route") === "1", background: query("background") === "1" }));
        }
        if (seg.length === 2 && seg[1] === "models" && req.method === "POST") return send(200, await accounts.turnModels(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "jobs" && req.method === "GET") return send(200, await accounts.jobs(caller));
        if (seg.length === 2 && seg[1] === "jobs" && req.method === "PUT") return send(200, await accounts.setJobModel(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "preferences" && req.method === "GET") return send(200, await accounts.preferences(caller));
        if (seg.length === 2 && seg[1] === "preferences" && req.method === "PUT") return send(200, await accounts.setPreferences(caller, await readJson(req)));
        if (seg.length === 2 && req.method === "GET" && seg[1] === "next") return send(200, await accounts.next(caller, url.searchParams.get("service")));
        if (seg[1] === "sign-in") {
          if (seg.length === 2 && req.method === "POST") return send(200, await accounts.startSignIn(caller, await readJson(req)));
          if (seg.length === 2 && req.method === "GET") return send(200, await accounts.signInStatus(caller, url.searchParams.get("state")));
          if (seg.length === 2 && req.method === "DELETE") return send(200, await accounts.cancelSignIn(caller, url.searchParams.get("state")));
          if (seg.length === 3 && seg[2] === "complete" && req.method === "POST") return send(200, await accounts.completeSignIn(caller, await readJson(req)));
          if (seg.length === 3 && seg[2] === "confirm" && req.method === "POST") return send(200, await accounts.confirmSignIn(caller, await readJson(req)));
        } else if (seg.length === 3 && seg[2] === "access" && req.method === "PUT") {
          let id;
          try {
            id = decodeURIComponent(seg[1]);
          } catch {
            throw new HttpError(400, "that is not an account");
          }
          return send(200, await accounts.give(caller, id, await readJson(req)));
        } else if (seg.length === 2 && req.method === "DELETE") {
          let id;
          try {
            id = decodeURIComponent(seg[1]);
          } catch {
            throw new HttpError(400, "that is not an account");
          }
          return send(200, await accounts.remove(caller, id));
        }
      }
      throw new HttpError(404, "not found", "not_found");
    } catch (err) {
      if (err instanceof HttpError) send(err.status, { ok: false, code: err.code, message: err.message });
      else if (err instanceof ChangeError || err instanceof StoreError) send(err.status ?? 500, { ok: false, code: err.code, message: err.message, problems: err.problems ?? [], ...(err.reason ? { reason: err.reason } : {}), ...(err.resetAt ? { resetAt: err.resetAt } : {}) });
      else {
        // The message of an unexpected error may carry a path or a value from the request: it goes to the log, not the caller.
        log({ level: "error", msg: "unhandled", error: String(err?.message ?? err).slice(0, 300) });
        send(500, { ok: false, code: "internal", message: "something went wrong; the operator can read the service log" });
      }
    } finally {
      log({ level: "info", method: req.method, path: url.pathname, status, who, ...(signedBy ? { key: signedBy } : {}), ms: Date.now() - started });
    }
  });
}
