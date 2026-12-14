// The Settings service's HTTP surface. Loopback, one bearer (the key the head holds, `SETTINGS_API_KEY`), and on every
// request the signed identity of the person (`x-vera-identity`, src/secrets/identity.mjs): the bearer says the caller
// is the head, the identity says on whose behalf, and the capability check in `settings.mjs` says whether that person may.
// Neither is enough alone, and neither comes from the body.
//
//   GET    /health                       liveness, no secrets, no auth
//   GET    /v1/state                     revision, configuration, credentials (set / not set), recent jobs, the caller's capabilities
//   GET    /v1/file?path=prompts/...md   the text of a prompt or a legal page, for the editor
//   GET    /v1/image?path=brand/...      { path, exists, type, base64 } a picture of the tenant's brand folder, for a voice's avatar
//   GET    /v1/tools                     per server, its tools and their eager-budget cost (read only)
//   GET    /v1/schema                    the tenant JSON Schema with label, help, group, restart class and `editable` per field
//   POST   /v1/changes                   { ops, files, credentials, expectedRevision, note }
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
//   GET    /v1/machine/connectors        the connectors the caller's connected machines receive: the servers they reach and one of their voices mounts, with those voices (and the client each works for) and what each says of the connector's tools; needs no capability (the head's relay asks it)
//   GET    /v1/machine/secrets?machineId=  the keys the caller's machine may read: [{ name, kind, note, path }], never a value; needs no capability, the grant on each key is the rule (the head's relay asks it)
//   GET    /v1/secrets                   the keys machines may read: name, note, kind, path, owner, what holds the value, the machines granted, whether a value is set and when it was last read; never a value; needs settings.read
//   PUT    /v1/secrets/:name             { value, machineId?, note?, kind?, path? } seals a value (201 for a new name, which the caller owns and which is granted to `machineId`); needs secrets.write
//   POST   /v1/secrets/:name/read        { machineId, owner } what older clients call: the same as the lease below, answered with the lease's id and end beside the value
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
//   GET    /v1/repos                     the repositories the coding agents work on, each with how it stands, or `enabled: false` with the reason
//   POST   /v1/repos                     { url } or { urls } adds repositories by their addresses in one change (201): the caller's own (`repositories.add`), or with { shared: true, roles? } shared ones (`settings.write`)
//   PUT    /v1/repos/:name               { roles: string[] | null } changes who is offered it (null: every role)
//   DELETE /v1/repos/:name               removes a shared one, or takes the caller out of a personal one's owners (the entry goes with the last)
//   GET    /v1/github                    the installation's GitHub app (live check, where it is installed) and the caller's own GitHub connection, never a token or a secret
//   GET    /v1/github/repositories[?fresh=1]  the repositories the app is installed on that the caller's own GitHub can push to, marked added, shared or available against the list, reused a minute (`fresh=1` asks GitHub again); needs repositories.add; 409 no_app or not_connected
//   POST   /v1/github/recheck           forgets what was cached of the app, where it is installed and what each person may do, so the next read asks GitHub again (the area calls it on coming back from GitHub's install page and on "check again")
//   POST   /v1/github/app/start         { org?, name?, host? } the manifest an administrator's browser posts to GitHub to make the app, with the single-use state and binding of the callback
//   POST   /v1/github/callbacks/app      { code, state, binding } the head's callback after GitHub made the app: converts the code and seals the app. Bearer only: no signed-in person at that moment
//   DELETE /v1/github/app                forgets the app and every person's tokens (the app stays on GitHub)
//   POST   /v1/github/user/start        { returnTo? } GitHub's authorize address for the caller's own connection, with the state and binding
//   POST   /v1/github/callbacks/user     { code, state, binding } the head's callback after a person authorised the app: seals their tokens. Bearer only
//   DELETE /v1/github/user               disconnects the caller's own GitHub and revokes its token
//   POST   /v1/github/access             { repo, host? } for the dispatch service: may the caller have a run on it (the app is installed there and their own GitHub can push)
//   POST   /v1/github/run-token          { repo, host?, access? } for the dispatch service: an installation token of the app narrowed to that one repository: `access` read (the default, contents and pull requests read: what an agent can reach) or write (contents and pull requests write: only the dispatch service's push bridge holds it)
//   GET    /v1/accounts/route?service=&model=  ALSO for the websearch service, with ITS OWN bearer (WEBSEARCH_API_KEY; the only route that bearer opens) and the identity the head signed for the audience `websearch`, forwarded as it came: which accounts that person may spend for `web_research` (`account` is ignored under that bearer)
//   POST   /v1/github/skills-token       (no body, no identity) for the skills service, with ITS OWN bearer (SKILLS_API_KEY; the only route that bearer opens): the same, contents write, on the tenant's skills.repo (404 no_skills_repo without one)
//   POST   /v1/github/clone-token        { repo, host? } for the dispatch service: the same, contents read only, for the clone and fetch (no person is asked about)
//   POST   /v1/github/pull-request       { repo, host?, head, base?, title, body?, draft? } for the dispatch service: opens it with the caller's own user token
//   GET    /v1/logos/connector/:name     the picture of a connector (the icon its server declares, else its host's favicon), or 404: the page draws a letter mark
//   GET    /v1/logos/site/:profile/:host the picture of one of the sites a browser profile is signed in to (its own favicon), or 404; bytes, not JSON, served inert
//   POST   /v1/connectors/test           { url, key? }, { catalog, key? } or { server } does the address (a catalog entry's, or a saved connector's with its saved key) answer like an MCP server; a saved connector's outcome is kept as its last check
//   GET    /v1/connectors/catalog        { entries } the catalog of supported connectors, each with the names of the connectors that are exactly it (`added`); needs connectors.add_supported
//   GET    /v1/connectors/catalog/:id/logo  the product's own logo of a catalog entry (an image, served inert), or 404
//   POST   /v1/connectors/discover       { url, key?, header?, scheme? } what is at the address: { ok, host, checks, auth, server, tools, proposal, logo }; needs connectors.add_custom
//   POST   /v1/connectors/proposal       { tools: [{ name, readOnly }] } what each tool would do by default: { proposal: { [name]: "free" | "asks" } }; needs connectors.add_custom
//   POST   /v1/connectors/:name/classify { readTools, expectedRevision } sets which tools of a custom connector just added run freely, once; a change like any other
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
//   GET    /v1/accounts/choices[?person=]  { person, role, proxy, groups }: the model picker of the caller, one group per account or key they may use; an administrator may name a person to read theirs
//   GET    /v1/accounts/next?service=    { service, accountId, accountLabel, reason, windows }: the account the caller's next turn on that service spends
//                                        own read per turn, never forwarded to a browser)
//   GET    /v1/accounts/route?service=&model=&account=  { service, autoSwitch, accounts: [{ id, prefix }] }: the accounts a turn may spend FOR THAT MODEL, in order (the one named first; one only when the person turned the switch off); the head's own read, per turn
//   GET    /v1/accounts/preferences      { preferences: { claude, codex } } each { autoSwitch, account }: the caller's own, switching to another account when one reaches its limit
//   PUT    /v1/accounts/preferences      { service, autoSwitch?, account? } sets the caller's own; an account the caller does not hold is refused (404)
//   GET    /v1/approvals                 the caller's own approval settings for their assignments, what they set, the default, what their role allows and what a run of theirs is started with (`dispatch.use`)
//   PUT    /v1/approvals                 { mode?, ask?, allow?, restrictedFolders? } changes the caller's own, each a value or null (the default); what the role does not allow is a 422
//
// A request body is JSON of at most 4 MB and is never logged (the log line holds the method, the path and the status); a response is never cached.
import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { ChangeError } from "./changes.mjs";
import { StoreError } from "./store.mjs";

const MAX_BODY = 4 * 1024 * 1024;
const ID = /^[0-9a-zA-Z-]{7,64}$/;
const REF = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SECRET = /^[a-z][a-z0-9-]{0,62}$/;
const LEASE = /^ls_[0-9a-f]{24}$/;
const APPROVAL = /^ap_[0-9a-f]{24}$/;
const PROFILE = /^[a-z][a-z0-9-]{1,31}$/;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CATALOG_ID = /^[a-z][a-z0-9-]{1,30}$/;
const SITE_HOST = /^[a-z0-9.-]{4,253}$/;
const REPO_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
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

/**
 * @param {{
 *   settings: ReturnType<import("./settings.mjs").createSettings>,
 *   accounts?: ReturnType<import("./accounts.mjs").createAccounts>,
 *   approvals?: ReturnType<import("./approvals.mjs").createApprovals>,
 *   backups?: ReturnType<import("./backups.mjs").createBackups>,
 *   updates?: ReturnType<import("./updates.mjs").createUpdates>,
 *   health?: ReturnType<import("./health.mjs").createHealth>,
 *   bearer: () => string,
 *   skillsBearer?: () => string,
 *   websearchBearer?: () => string,
 *   identifyWebsearch?: (headers: Record<string, unknown>) => { ok: true, caller: { email: string, userId?: string } } | { ok: false, status: number, reason: string },
 *   linkedAccounts?: ReturnType<import("./linked-accounts.mjs").createLinkedAccounts>,
 *   googleAccounts?: ReturnType<import("./google-accounts.mjs").createGoogleAccounts>,
 *   identify: (headers: Record<string, unknown>) => { ok: true, caller: { email: string, userId?: string } } | { ok: false, status: number, reason: string },
 *   log?: (line: object) => void,
 * }} options
 */
export function createServer({ settings, accounts, approvals, linkedAccounts, googleAccounts, backups, updates, health, bearer, skillsBearer = () => "", websearchBearer = () => "", identifyWebsearch = () => ({ ok: false, status: 401, reason: "no identity for the websearch service" }), identify, log = () => {} }) {
  return createHttpServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    let status = 500;
    let who = null;
    const send = (code, body, extra = {}) => {
      status = code;
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(text), ...extra });
      res.end(text);
    };
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
      if (!url.pathname.startsWith("/v1/")) throw new HttpError(404, "not found", "not_found");

      const auth = String(req.headers.authorization ?? "");
      const key = bearer();
      const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!key || !given || !sameSecret(given, key)) {
        // The skills service's own bearer opens one route, the token of the skills repository, and nothing else: it signs no identity, so no other route would take it.
        const skillsKey = skillsBearer();
        if (req.method === "POST" && url.pathname === "/v1/github/skills-token" && skillsKey && given && sameSecret(given, skillsKey)) {
          who = "skills-service";
          return send(200, await settings.github.skillsToken());
        }
        // The websearch service's own bearer opens one route, the accounts a person may spend, and only for the identity the head signed for it (audience `websearch`) that the service
        // forwards unchanged: it holds no key that signs a person, so a forged or Settings-audience identity is refused here.
        const websearchKey = websearchBearer();
        if (req.method === "GET" && url.pathname === "/v1/accounts/route" && accounts !== undefined && websearchKey && given && sameSecret(given, websearchKey)) {
          const forwarded = identifyWebsearch(req.headers);
          if (!forwarded.ok) throw new HttpError(forwarded.status, forwarded.reason, forwarded.status === 401 ? "unauthorized" : "forbidden");
          who = forwarded.caller.email ?? null;
          return send(200, await accounts.route(forwarded.caller, url.searchParams.get("service"), { model: url.searchParams.get("model") ?? undefined }));
        }
        throw new HttpError(401, "the key is wrong", "unauthorized");
      }
      // The two callbacks of the GitHub flows. The head has no signed-in person when GitHub sends the browser back, so there is no identity to check: the bearer says it is
      // the head, and the person is the one the single-use state names (`github.mjs`).
      if (req.method === "POST" && (url.pathname === "/v1/github/callbacks/app" || url.pathname === "/v1/github/callbacks/user")) {
        who = "github-callback";
        const body = await readJson(req);
        return send(200, url.pathname.endsWith("/app") ? await settings.github.completeApp(body) : await settings.github.completeUser(body));
      }
      const identity = identify(req.headers);
      if (!identity.ok) throw new HttpError(identity.status, identity.reason, identity.status === 401 ? "unauthorized" : "forbidden");
      const caller = identity.caller;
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
      if (req.method === "GET" && seg[0] === "tools" && seg.length === 1) return send(200, await settings.tools(caller));
      if (req.method === "GET" && seg[0] === "file" && seg.length === 1) return send(200, await settings.textFile(caller, url.searchParams.get("path")));
      if (req.method === "GET" && seg[0] === "image" && seg.length === 1) return send(200, await settings.imageFile(caller, url.searchParams.get("path")), IMAGE_HEADERS(url.searchParams.get("path")));
      if (req.method === "POST" && seg[0] === "changes" && seg.length === 1) return send(200, await settings.change(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "undo" && seg.length === 1) return send(200, await settings.undo(caller, await readJson(req)));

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
      if (req.method === "GET" && seg[0] === "machine" && seg.length === 2 && seg[1] === "connectors") return send(200, await settings.machineConnectors.list(caller));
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
      if (seg[0] === "repos") {
        if (req.method === "GET" && seg.length === 1) return send(200, await settings.repos.list(caller));
        if (req.method === "POST" && seg.length === 1) return send(201, await settings.repos.add(caller, await readJson(req)));
        if (req.method === "PUT" && seg.length === 2 && REPO_NAME.test(seg[1])) return send(200, await settings.repos.setRoles(caller, seg[1], await readJson(req)));
        if (req.method === "DELETE" && seg.length === 2 && REPO_NAME.test(seg[1])) return send(200, await settings.repos.remove(caller, seg[1]));
      }
      if (seg[0] === "github") {
        if (seg.length === 1 && req.method === "GET") return send(200, await settings.github.show(caller));
        if (seg.length === 2 && seg[1] === "repositories" && req.method === "GET") return send(200, await settings.github.reachable(caller, { fresh: url.searchParams.get("fresh") === "1" }));
        if (seg.length === 2 && seg[1] === "recheck" && req.method === "POST") return send(200, await settings.github.recheck(caller));
        if (seg.length === 3 && seg[1] === "app" && seg[2] === "start" && req.method === "POST") return send(200, await settings.github.startApp(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "app" && req.method === "DELETE") return send(200, await settings.github.removeApp(caller));
        if (seg.length === 3 && seg[1] === "user" && seg[2] === "start" && req.method === "POST") return send(200, await settings.github.startUser(caller, await readJson(req)));
        if (seg.length === 2 && seg[1] === "user" && req.method === "DELETE") return send(200, await settings.github.disconnectUser(caller));
        if (seg.length === 2 && req.method === "POST") {
          if (seg[1] === "access") return send(200, await settings.github.access(caller, await readJson(req)));
          if (seg[1] === "run-token") return send(200, await settings.github.runToken(caller, await readJson(req)));
          if (seg[1] === "clone-token") return send(200, await settings.github.cloneToken(caller, await readJson(req)));
          if (seg[1] === "pull-request") return send(200, await settings.github.pullRequest(caller, await readJson(req)));
        }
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
      if (req.method === "POST" && seg[0] === "connectors" && seg[1] === "discover" && seg.length === 2) return send(200, await settings.discoverConnector(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg[1] === "proposal" && seg.length === 2) return send(200, await settings.proposeTools(caller, await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "classify" && SERVER_NAME.test(seg[1])) return send(200, await settings.classifyConnector(caller, seg[1], await readJson(req)));
      if (req.method === "POST" && seg[0] === "connectors" && seg.length === 3 && seg[2] === "check" && SERVER_NAME.test(seg[1])) return send(200, await settings.recordConnectorCheck(caller, seg[1], await readJson(req)));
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
      if (approvals !== undefined && seg[0] === "approvals" && seg.length === 1) {
        if (req.method === "GET") return send(200, await approvals.read(caller));
        if (req.method === "PUT") return send(200, await approvals.write(caller, await readJson(req)));
      }
      if (accounts !== undefined && seg[0] === "accounts") {
        if (seg.length === 1 && req.method === "GET") return send(200, await accounts.list(caller));
        if (seg.length === 2 && req.method === "GET" && seg[1] === "route") return send(200, await accounts.route(caller, url.searchParams.get("service"), { model: url.searchParams.get("model") ?? undefined, account: url.searchParams.get("account") ?? undefined }));
        if (seg.length === 2 && req.method === "GET" && seg[1] === "choices") return send(200, await accounts.choices(caller, { person: url.searchParams.get("person") ?? undefined }));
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
      else if (err instanceof ChangeError || err instanceof StoreError) send(err.status ?? 500, { ok: false, code: err.code, message: err.message, problems: err.problems ?? [] });
      else {
        // The message of an unexpected error may carry a path or a value from the request: it goes to the log, not the caller.
        log({ level: "error", msg: "unhandled", error: String(err?.message ?? err).slice(0, 300) });
        send(500, { ok: false, code: "internal", message: "something went wrong; the operator can read the service log" });
      }
    } finally {
      log({ level: "info", method: req.method, path: url.pathname, status, who, ms: Date.now() - started });
    }
  });
}
