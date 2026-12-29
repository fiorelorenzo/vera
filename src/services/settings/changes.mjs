// From a request (operations on `tenant.yaml`, files, and the text now on disk) to a verdict: the new text, what
// changed, what it needs to take effect, and every reason it must be refused. Nothing here writes anything.
//
// A change is refused, in this order of cheapness, when: an operation is malformed (`ops.mjs`); the result changes a path
// the head may not write (`fields.mjs`); it touches a connector the install runs, or one that is not plain HTTP, or one that
// points at the box itself; it writes a credential name or file name that is not a plain one; it points a voice or the
// brand at a file outside the directories the head may write; or the result is not a valid tenant (`parseTenantText`, the
// same validation `veractl render` starts with, so what is accepted here renders).
import { lookup } from "node:dns/promises";
import { BlockedTargetError, parseTarget, resolvePublic } from "../websearch/url-guard.mjs";
import { parse as parseYaml } from "yaml";
import { OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF, codeReaderServer, desktopServer, isCodeReaderService, parseTenantText } from "../../tenant/tenant.mjs";
import { FILES_CREDENTIAL_REFS, fileCredentialRefs } from "../../tenant/file-storage.mjs";
import { isDesktopService } from "../../tenant/service-servers.mjs";
import { KIND_SPEC, credentialOf } from "../../providers/model-providers.mjs";
import { contrastRatio } from "../../render/brand/contrast.mjs";
import { svgProblem } from "../../render/brand/svg-safety.mjs";
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { CAPABILITY, CLASS_ORDER, changedPaths, classify, fieldFor, policyFor } from "./fields.mjs";
import { CODE_REF_PREFIX, MAIL_PASSWORD_REF } from "../../tenant/tenant.mjs";
import { agentProblems, codeChange, codeRefsOf } from "./code.mjs";
import { teamsRefusalOf } from "../../install/update/teams.mjs";
import { OpsError, applyOps, getAt, pathToString } from "./ops.mjs";
import { MAX_IMAGE_SIDE, MIN_IMAGE_SIDE, imageSize } from "./image-size.mjs";
import { modelProblems } from "./models.mjs";
import { NO_CATALOG, additionCapabilities, additionsOf } from "./connector-adds.mjs";
import { isDatabaseServer } from "./connector-catalog/database.mjs";
import { isInstallServer, isMessagingServer, isOwnServer, refsOfServer } from "./servers.mjs";
import { foreignProblems, personalVerdict, refsOfPersonal } from "./personal.mjs";
import { outsideProblems } from "./outside.mjs";
import { secretProblems } from "./secret-rules.mjs";

export class ChangeError extends Error {
  /** @param {string} message @param {{ code?: string, status?: number, problems?: Array<{path?: string, message: string}> }} [info] */
  constructor(message, { code = "invalid", status = 422, problems = [] } = {}) {
    super(message);
    this.name = "ChangeError";
    this.code = code;
    this.status = status;
    this.problems = problems;
  }
}

export const TEXT_FILE = /^(prompts|legal)\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,60}\/){0,3}[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.md$/;
export const IMAGE_FILE = /^brand\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,60}\/){0,3}[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.(png|jpe?g|webp|svg)$/;
const SVG_VIEWBOX = /viewBox\s*=\s*["']\s*([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)\s*["']/;
export const MIN_CONTRAST = 4.5;
export const MAX_TEXT_FILE = 64 * 1024;
export const MAX_IMAGE_FILE = 1024 * 1024;
const REF_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/**
 * A credential the head creates is named `CONN_<NAME>`: the name becomes an environment variable of the head (`secrets.env`), and
 * a prefix no variable of the head, LibreChat or the runtime starts with is what keeps `JWT_SECRET`, `NODE_OPTIONS` or
 * `TENANT_ACCESS` from being written from here.
 */
export const NEW_REF = /^CONN_[A-Z0-9_]{1,50}$/;
const CREDENTIAL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** What the install itself reads from a credential file, so the head can neither replace nor rename it. */
const FIXED_REFS = ["SETTINGS_API_KEY", "WATCH_API_KEY", "PAGES_API_KEY", "PROJECTS_API_KEY", "PLANNING_API_KEY", "CODE_API_KEY", "CODE_READER_API_KEY", "ARTIFACTS_API_KEY", "SKILLS_API_KEY"];

export { isInstallServer, refsOfServer };

/**
 * The credential names a service reads straight from the file (its token file, an installed server's bearer) or
 * that the installation uses for itself: the head may list them as set or not set, never write them. Everything else is what a
 * hosted connector or a sign-in needs, which is read by the renderer only, through the vault.
 */
export function managedRefs(tenant) {
  const refs = new Set(FIXED_REFS);
  for (const sender of tenant?.inbox?.senders ?? []) refs.add(sender.tokenRef);
  for (const server of tenant?.servers ?? []) if (isInstallServer(server)) for (const ref of refsOfServer(server)) refs.add(ref);
  return refs;
}

/** The head's own secrets, under the names an install gives them: sign-in, sessions, stored keys, database, push, and the token a removed tunnel may have left. */
const HEAD_SECRETS = ["CREDS_KEY", "CREDS_IV", "JWT_SECRET", "JWT_REFRESH_SECRET", "MONGO_PASSWORD", "TENANT_PUSH_PUBLIC_KEY", "TUNNEL_TOKEN", ...OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF];

/** Every credential that is the installation's own, so none that Vera Code is pointed at (and sends to a tracker or a code host). */
export function installationRefs(tenant) {
  return new Set([...managedRefs(tenant), ...HEAD_SECRETS]);
}

/**
 * The credentials a machine key may name and the head may set, replace or remove: those a connector of the head's own (plain HTTPS, not the installation's)
 * signs in with, and the keys of the model providers, and no other. A sign-in's, a head variable's or an orphan's value is the
 * operator's.
 */
export function editableRefs(tenant) {
  // A key of Vera Code is never lent to a machine or a run, also where a hand edit made a connector name it.
  const code = new Set(codeRefsOf(tenant));
  return new Set([...keyRefs(tenant)].filter((ref) => !code.has(ref) && !ref.startsWith(CODE_REF_PREFIX)));
}

/** The keys of the head's own connectors and of the model providers. */
function keyRefs(tenant) {
  const managed = managedRefs(tenant);
  const refs = new Set();
  for (const server of tenant?.servers ?? []) if (!isInstallServer(server)) for (const ref of refsOfServer(server)) if (!managed.has(ref)) refs.add(ref);
  for (const provider of tenant?.models?.providers ?? []) {
    const ref = KIND_SPEC[provider.kind] ? credentialOf(provider) : null;
    if (ref && !managed.has(ref)) refs.add(ref);
  }
  return refs;
}

/**
 * What the head may WRITE: `editableRefs`, and the OAuth client of company sign-in. An installation made before the person had the client keeps a marker for it and is
 * finished here (`veractl install`'s "left to Settings"), and a client secret that expired is replaced here. Deliberately not `editableRefs`: that set also decides which
 * credentials a machine key or a sandbox may be leased (`secret-rules.mjs`), and the client secret is never given to a machine. The session secret is in neither: replacing
 * it signs every person out, so it stays the operator's.
 */
export function writableRefs(tenant) {
  const refs = keyRefs(tenant);
  // The key of the file store (`storage.mjs`, the owner's alone): what `storage.files` names and the names Settings gives it.
  // Vera Code's keys that Settings made (`code-setup.mjs`): not `editableRefs`, so none is ever lent to a machine or a run.
  for (const ref of codeRefsOf(tenant)) if (ref.startsWith(CODE_REF_PREFIX) && !managedRefs(tenant).has(ref)) refs.add(ref);
  for (const ref of [...fileCredentialRefs(tenant), ...Object.values(FILES_CREDENTIAL_REFS), MAIL_PASSWORD_REF]) if (!managedRefs(tenant).has(ref) && Object.hasOwn(tenant?.credentials ?? {}, ref)) refs.add(ref);
  if (tenant?.auth?.kind === "oidc") for (const ref of OIDC_CREDENTIAL_REFS) if (!managedRefs(tenant).has(ref) && Object.hasOwn(tenant.credentials ?? {}, ref)) refs.add(ref);
  return refs;
}

const fileKey = (value) => (typeof value === "string" ? `file:${value.toLowerCase()}` : `path:${String(value?.path ?? "").toLowerCase()}`);

// ---- connectors ------------------------------------------------------------------------------------------------------

/** A connector the head adds must be reachable on the public internet: never the box, its network or the metadata service. */
/**
 * The address policy is the page reader's (`src/services/websearch/url-guard.mjs`, one policy for both): an IP literal must be a
 * public address (an allowlist for IPv6, every mapped, translated and link-local form included), and a name must resolve, now, to
 * public addresses only (one private answer among public ones refuses it).
 */
export async function checkConnectorUrl(raw, resolve) {
  let target;
  try {
    target = parseTarget(raw);
  } catch (err) {
    return `${err.message} (this address is inside this machine's network, or is not a public https address)`;
  }
  if (target.url.protocol !== "https:") return "its address must start with https://";
  const host = target.host;
  if (host.endsWith(".local") || host.endsWith(".internal")) return `${host} is a name of this machine or its network`;
  if (target.literal) return null;
  try {
    await resolvePublic(host, resolve);
  } catch (err) {
    return err instanceof BlockedTargetError ? `${err.message} (inside this machine's network)` : `${host} does not resolve`;
  }
  return null;
}

const authUrls = (server) => [server.auth?.authorizationUrl, server.auth?.tokenUrl, server.auth?.redirectUri].filter(Boolean);

/** The credentials `server` names that it did not before: each must be one created for it, never the installation's and never another connector's. */
function credentialRefProblems(server, prior, after, managed, at) {
  const problems = [];
  const had = new Set(prior ? refsOfServer(prior) : []);
  for (const ref of refsOfServer(server)) {
    if (had.has(ref)) continue;
    const others = (after.servers ?? []).filter((o) => o !== server && o.name !== server.name);
    if (managed.has(ref)) problems.push({ path: "servers", message: `${at}: the credential ${ref} belongs to the installation and cannot be given to a connector` });
    else if (others.some((o) => refsOfServer(o).includes(ref))) problems.push({ path: "servers", message: `${at}: the credential ${ref} is already used by another connector; a connector has a key of its own` });
    else if (!NEW_REF.test(ref)) problems.push({ path: "servers", message: `${at}: a new connector's key is a credential created for it, named CONN_ followed by capitals, digits or _ (not ${ref})` });
  }
  return problems;
}

/**
 * What a change does to connectors. A connector the head adds or changes is plain HTTPS to a public address (its sign-in addresses
 * too: a token endpoint is where the client secret goes), and a key it names is one the head created for it: not one the
 * installation uses, not one another connector uses, and named `CONN_...`, so no stored credential can be sent to an address of the
 * writer's choosing. Any change to a connector's address or sign-in takes `credentials.write` as well (`needsCredentials`).
 */
async function connectorProblems(before, after, resolve, replaced = new Set(), catalog = NO_CATALOG) {
  const problems = [];
  let needsCredentials = false;
  const priorServers = new Map((before.servers ?? []).map((s) => [s.name, s]));
  const next = new Set((after.servers ?? []).map((s) => s.name));
  const managed = new Set([...managedRefs(before), ...managedRefs(after)]);
  for (const server of after.servers ?? []) {
    const prior = priorServers.get(server.name);
    if (prior && JSON.stringify(prior) === JSON.stringify(server)) continue;
    // The code reader's and the desktop's entries are the product's own, there because its feature is on and not because anybody added it.
    if (isCodeReaderService(server) && JSON.stringify(server) === JSON.stringify(codeReaderServer(after))) continue;
    if (isDesktopService(server) && JSON.stringify(server) === JSON.stringify(desktopServer(after))) continue;
    // Which machines receive a connector, and how far it may be opened outside Vera, say nothing of where it is or how it signs in, so they may change on one the head could not add:
    // one on the installation's own address, which reaches no machine until the file names it, web search, or a process.
    const unscoped = ({ machines: _machines, outside: _outside, ...rest }) => JSON.stringify(rest);
    if (prior && unscoped(prior) === unscoped(server)) continue;
    const at = `servers: "${server.name}"`;
    if (isOwnServer(server) || server.name === "websearch" || isBrowserMount(server.name)) {
      problems.push({ path: "servers", message: `${at} is run by the installation and is changed by the operator, not from the head` });
      continue;
    }
    // A PostgreSQL connector exactly as the catalog's entry produces it (the image's launcher on one credential `CONN_*`, nobody signing in, `execute_sql` free only when it is read only) is what the supported door adds.
    // Its process is the image's and what it reaches is the database the person typed, so the public-address policy below does not apply to it; it carries a credential (its connection), so adding it takes `credentials.write` too.
    // One already there may change what asks (`approval`) and nothing of how it starts; anything else that runs a command is the operator's.
    if (isDatabaseServer(server)) {
      const own = catalog.match(server);
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      if (!(own && catalog.get?.(own)?.auth?.kind === "database") && !(prior && isDatabaseServer(prior) && same(prior.transport, server.transport) && same(prior.auth, server.auth))) {
        problems.push({ path: "servers", message: `${at} is a PostgreSQL connector, which is added from the catalog exactly as its wizard writes it; any other change to how it starts is made by the operator` });
        continue;
      }
      if (!prior) needsCredentials = true;
      problems.push(...credentialRefProblems(server, prior, after, managed, at));
      continue;
    }
    if (server.transport?.kind !== "streamable-http") {
      problems.push({ path: "servers", message: `${at} is not an HTTP connector; one that starts a process on the machine is set up by the operator` });
      continue;
    }
    // A WhatsApp or Telegram account exactly as its catalog entry produces it is what the supported door adds (the person's own, linked from the Connections page by the service itself, which writes it and its key:
    // nothing in it is typed), and its address is the installation's own container's, so the public-address policy below does not apply. One already there may change what asks (`approval`, the tool lists) and
    // nothing of its address, its door or its `hosted` block; any other is the operator's.
    const own = catalog.match(server);
    if (isMessagingServer(server)) {
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      if (!own && !(prior && isMessagingServer(prior) && same(prior.transport, server.transport) && same(prior.auth, server.auth) && same(prior.hosted, server.hosted))) {
        problems.push({ path: "servers", message: `${at} is a WhatsApp or Telegram account, which is made from the catalog by the person it belongs to; any other change to how it is reached is made by the operator` });
      }
      continue;
    }
    // A hosted account exactly as the catalog's entry produces it (its loopback address in the range the catalog gives, its client file named after it, no key) is what the supported
    // door adds, and its address is the installation's own container's, so the public-address policy below does not apply to it. One that is not exactly that falls through to the policy and is refused.
    // It carries a client file (a credential made with `credentials.write`), so adding or changing it takes that capability too.
    if (own && catalog.get?.(own)?.auth?.kind === "hosted") {
      needsCredentials = true;
      continue;
    }
    // A new connector needs `credentials.write` when it names a key (a connector that signs in with the person's own account names none, and
    // adding it holds nothing secret); one already there, when its address or sign-in moves.
    if (prior ? JSON.stringify(prior.transport) !== JSON.stringify(server.transport) || JSON.stringify(prior.auth) !== JSON.stringify(server.auth) : refsOfServer(server).length > 0) needsCredentials = true;
    // Re-pointing a connector keeps the key it already has, which would then be sent to the new host: only to the same host, or
    // with the key replaced in the same change (`replaced`, the refs whose value this change sets or removes).
    if (prior) {
      const hosts = (s) => new Set([s.transport?.url, ...authUrls(s)].filter(Boolean).map((u) => { try { return new URL(u).host.toLowerCase(); } catch { return u; } }));
      const was = hosts(prior);
      const moved = [...hosts(server)].filter((h) => !was.has(h));
      const keys = refsOfServer(server).filter((ref) => refsOfServer(prior).includes(ref));
      if (moved.length > 0 && keys.length > 0 && !keys.every((ref) => replaced.has(ref))) {
        problems.push({ path: "servers", message: `${at}: its address moves to ${moved.join(", ")}, and it would take its stored key there; type the key again in the same change (or keep the same host)` });
      }
    }
    for (const url of [server.transport.url, ...authUrls(server)]) {
      const why = await checkConnectorUrl(url, resolve);
      if (why) problems.push({ path: "servers", message: `${at}: ${why}` });
    }
    problems.push(...credentialRefProblems(server, prior, after, managed, at));
  }
  for (const [name, prior] of priorServers) {
    // Gone with its feature, as it came.
    if (!next.has(name) && isDesktopService(prior) && JSON.stringify(prior) === JSON.stringify(desktopServer(before))) continue;
    if (!next.has(name) && (isOwnServer(prior) || name === "websearch" || isBrowserMount(name))) problems.push({ path: "servers", message: `servers: "${name}" is run by the installation and cannot be removed from the head` });
  }
  return { problems, needsCredentials };
}

// ---- credentials map and file references -----------------------------------------------------------------------------

/** Who outside `code` signs in with which credential: the connectors and the model providers. */
const holdersOf = (config) => [
  ...(config.servers ?? []).flatMap((server) => refsOfServer(server).map((ref) => [`the connector "${server.name}"`, ref])),
  // A kind nobody knows names no credential here: the schema refuses the provider, with its own words.
  ...(config.models?.providers ?? []).flatMap((provider) => (KIND_SPEC[provider.kind] && credentialOf(provider) ? [[`the provider "${provider.id}"`, credentialOf(provider)]] : [])),
];

/**
 * A key of Vera Code is sent to a tracker or a code host and nowhere else, so no connector or provider may name one (that would send it to
 * an address of the writer's choosing), and Vera Code is pointed at no key of theirs. What a change takes away from `code` counts too. A pair
 * the file already had is left to whoever wrote it.
 */
function codeKeyProblems(before, after) {
  const was = new Set(codeRefsOf(before));
  const code = new Set([...was, ...codeRefsOf(after)]);
  const had = new Set(holdersOf(before).filter(([, ref]) => was.has(ref)).map((pair) => pair.join()));
  return holdersOf(after)
    .filter(([who, ref]) => code.has(ref) && !had.has([who, ref].join()))
    .map(([who, ref]) => ({ path: "code", message: `${who} and Vera Code cannot share the credential ${ref}: each has a key of its own` }));
}

/**
 * What a change does to the credentials map. A new credential is `CONN_...` with a plain file name no other credential uses (and,
 * checked when the change is made, no file that already exists). An existing one keeps its file: re-pointing it at another file
 * is how a stored value would be overwritten or read back, so it is the operator's. The installation's own are never touched.
 */
function credentialProblems(before, after, managed) {
  const problems = [];
  const refs = new Set([...Object.keys(before.credentials ?? {}), ...Object.keys(after.credentials ?? {})]);
  for (const ref of refs) {
    const was = before.credentials?.[ref];
    const now = after.credentials?.[ref];
    if (JSON.stringify(was) === JSON.stringify(now)) continue;
    const at = `credentials.${ref}`;
    if (managed.has(ref)) {
      problems.push({ path: at, message: `the credential ${ref} belongs to the installation and is not changed from the head` });
    } else if (was !== undefined && now !== undefined) {
      problems.push({ path: at, message: `the file of the credential ${ref} is not changed from the head: replace its value instead` });
    } else if (now !== undefined) {
      if (!NEW_REF.test(ref) && ref !== MAIL_PASSWORD_REF && !Object.values(FILES_CREDENTIAL_REFS).includes(ref)) problems.push({ path: at, message: `a new credential is named CONN_ followed by capitals, digits or _ (not ${ref}): its name becomes a variable of the head` });
      else if (typeof now !== "string" || !CREDENTIAL_FILE.test(now)) problems.push({ path: at, message: `a credential is a plain name and a plain file name (letters, digits, . _ -), not a path` });
      else {
        const mine = fileKey(now);
        const clash = [...refs].find((other) => other !== ref && after.credentials?.[other] !== undefined && fileKey(after.credentials[other]) === mine);
        if (clash) problems.push({ path: at, message: `the file ${now} is already the file of ${clash}; a credential has a file of its own` });
      }
    }
  }
  return problems;
}

/** Changed string values that would add a line to an environment file or are not text (a line break, a NUL). */
const MULTILINE_OK = new Set(["welcome", "persona.description"]);
function controlCharProblems(paths, after) {
  const problems = [];
  for (const path of paths) {
    const value = getAt(after, path);
    const text = pathToString(path);
    if (typeof value !== "string" || !/[\r\n\0]/.test(value)) continue;
    if (MULTILINE_OK.has(text.replace(/\.[a-z]{2}(-[A-Z]{2})?$/, "")) || /^voices\[\d+\]\.description/.test(text)) continue;
    problems.push({ path: text, message: `${text} has a line break or an unreadable character; it is one line of text` });
  }
  return problems;
}

const FILE_REFERENCES = [
  { pattern: /^voices\[\d+\]\.prompt$/, re: TEXT_FILE, dir: "prompts" },
  { pattern: /^legal\./, re: TEXT_FILE, dir: "legal" },
  { pattern: /^brand\.mark\.logo$/, re: IMAGE_FILE, dir: "brand" },
  { pattern: /^voices\[\d+\]\.avatar\.logo$/, re: IMAGE_FILE, dir: "brand" },
];

function fileReferenceProblems(paths, after) {
  const problems = [];
  for (const path of paths) {
    const text = pathToString(path);
    const rule = FILE_REFERENCES.find((r) => r.pattern.test(text));
    const value = getAt(after, path);
    if (!rule || value === undefined) continue;
    if (typeof value !== "string" || !rule.re.test(value)) problems.push({ path: text, message: `must name a file under ${rule.dir}/ (letters, digits, . _ - and folders), not "${String(value).slice(0, 60)}"` });
  }
  return problems;
}

// ---- files ----------------------------------------------------------------------------------------------------------

const MAGIC = { png: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), jpg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8, jpeg: (b) => MAGIC.jpg(b), webp: (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" };

/** Validates the files of a request; returns `{ path, bytes }` entries (a `null` `bytes` removes the file) or throws `ChangeError`. */
export function checkFiles(files = []) {
  if (!Array.isArray(files)) throw new ChangeError("files must be a list", { code: "invalid", status: 400 });
  if (files.length > 20) throw new ChangeError("a change carries at most 20 files", { status: 413, code: "too_large" });
  const seen = new Set();
  return files.map((file, i) => {
    const where = `file ${i + 1}`;
    if (!file || typeof file.path !== "string") throw new ChangeError(`${where}: a file needs a path`, { code: "invalid", status: 400 });
    const text = TEXT_FILE.test(file.path);
    const image = IMAGE_FILE.test(file.path);
    if (!text && !image) throw new ChangeError(`${where}: ${file.path.slice(0, 80)} is outside what the head may write (prompts/ and legal/ markdown, brand/ images)`, { code: "forbidden", status: 403, problems: [{ path: file.path, message: "not an allowed file" }] });
    if (seen.has(file.path)) throw new ChangeError(`${where}: ${file.path} appears twice`, { status: 400, code: "invalid" });
    seen.add(file.path);
    if (file.remove === true) return { path: file.path, bytes: null, kind: text ? "text" : "image" };
    let bytes;
    if (text) {
      if (typeof file.content !== "string") throw new ChangeError(`${where}: a markdown file needs a content text`, { status: 400, code: "invalid" });
      bytes = Buffer.from(file.content, "utf8");
      if (bytes.length > MAX_TEXT_FILE) throw new ChangeError(`${where}: a text file is at most ${MAX_TEXT_FILE / 1024} KB`, { status: 413, code: "too_large" });
    } else {
      if (typeof file.base64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.base64)) throw new ChangeError(`${where}: an image needs base64 content`, { status: 400, code: "invalid" });
      bytes = Buffer.from(file.base64, "base64");
      if (bytes.length > MAX_IMAGE_FILE) throw new ChangeError(`${where}: an image is at most ${MAX_IMAGE_FILE / 1024} KB`, { status: 413, code: "too_large" });
      const ext = file.path.split(".").at(-1).toLowerCase();
      if (ext === "svg") {
        const svg = bytes.toString("utf8");
        if (!/<svg[\s>]/i.test(svg)) throw new ChangeError(`${where}: the file is not an SVG drawing`, { code: "invalid" });
        const unsafe = svgProblem(svg);
        if (unsafe !== null) throw new ChangeError(`${where}: this SVG is refused because ${unsafe}`, { code: "invalid", problems: [{ path: file.path, message: unsafe }] });
        // The avatar drawing fits the logo by its viewBox (`brand/render-avatars.mjs`): without one it stops, after the change is saved.
        const box = SVG_VIEWBOX.exec(svg);
        if (!box || !(Number(box[3]) > 0) || !(Number(box[4]) > 0)) throw new ChangeError(`${where}: the SVG has no viewBox, so a picture cannot be drawn from it; export it again with one`, { code: "invalid" });
      } else {
        if (!MAGIC[ext](bytes)) throw new ChangeError(`${where}: the file is not a real ${ext.toUpperCase()} image`, { code: "invalid" });
        const size = imageSize(bytes, ext);
        if (size === null) throw new ChangeError(`${where}: the size of the image cannot be read`, { code: "invalid" });
        if (size.width < MIN_IMAGE_SIDE || size.height < MIN_IMAGE_SIDE) throw new ChangeError(`${where}: an image is at least ${MIN_IMAGE_SIDE} by ${MIN_IMAGE_SIDE} pixels (this one is ${size.width} by ${size.height})`, { code: "invalid" });
        if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE) throw new ChangeError(`${where}: an image is at most ${MAX_IMAGE_SIDE} by ${MAX_IMAGE_SIDE} pixels (this one is ${size.width} by ${size.height})`, { status: 413, code: "too_large" });
      }
    }
    return { path: file.path, bytes, kind: text ? "text" : "image" };
  });
}

// ---- faces -----------------------------------------------------------------------------------------------------------

/** The indexes of the voices, the same before and after, whose avatar is a character on either side. */
function facedVoices(before, after) {
  const faced = new Set();
  for (const [i, voice] of (after.voices ?? []).entries()) {
    const was = before.voices?.[i];
    if (was?.id === voice.id && (was.avatar?.kind === "character" || voice.avatar?.kind === "character")) faced.add(i);
  }
  return faced;
}

/** What decides a voice's still picture: every character draws the same one, the voice's initial (`render-avatars.mjs`). */
const stillOf = (avatar) => (avatar?.kind === "character" ? "character" : JSON.stringify(avatar));

// ---- the whole verdict -----------------------------------------------------------------------------------------------

const clip = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? undefined : text.length > 240 ? `${text.slice(0, 240)}...` : text;
};


/**
 * `ops` is the usual way to ask for a change; `afterText` asks for the whole new file (an undo, an import) and `checkedFiles`
 * are files already validated (an undo restores what was there). `trusted` is the operator at a shell, who is bound by the
 * schema but not by what the head may write.
 *
 * `actor` is the email of the person making the change. A change from Settings may not touch another person's own connector
 * (`personal.mjs`, `foreignProblems`). With `personal` the change is a person's own, made from the Connections page: it is judged by what
 * it did to the file (`personalVerdict`: their own connectors and what mounts them, nothing else) instead of by the capability of each
 * path, and adding or changing a connector needs the capability of its kind, removing one needs none.
 *
 * @param {{ text: string, ops?: object[], afterText?: string, files?: object[], checkedFiles?: object[], replacedRefs?: string[], trusted?: boolean, actor?: string|null, personal?: boolean, catalog?: { match: (server: object) => unknown }, authorize?: (capabilities: Set<string>, ownKeys: boolean) => void, resolve?: (host: string) => Promise<Array<{address: string}>> }} input
 * @returns {Promise<{ afterText: string, paths: Array<Array<string|number>>, summary: object[], files: object[], capabilities: string[], ownKeys: boolean, restart: string, services: string[], pictures: boolean, tenant: object }>}
 *   A `ChangeError` carries every problem found.
 */
export async function prepareChange({ text, ops = [], afterText: given, files = [], checkedFiles, replacedRefs = [], trusted = false, actor = null, personal = false, catalog = NO_CATALOG, authorize, resolve = (host) => lookup(host, { all: true }) }) {
  let afterText = given;
  try {
    if (afterText === undefined) afterText = ops.length > 0 ? applyOps(text, ops) : text;
  } catch (err) {
    if (err instanceof OpsError) throw new ChangeError(err.message, { code: "invalid", status: 400, problems: [{ path: err.path ? pathToString(err.path) : undefined, message: err.message }] });
    throw err;
  }
  const checked = checkedFiles ?? checkFiles(files);
  const before = parseYaml(text) ?? {};
  const after = parseYaml(afterText) ?? {};
  const paths = changedPaths(before, after);
  // Operations that change nothing leave the file as it is: the YAML is re-serialised to apply them, and a re-serialised
  // file that means the same thing is not a change.
  if (given === undefined && paths.length === 0) afterText = text;

  const problems = [];
  let modelIntegrity = [];
  const capabilities = new Set();
  let ownKeys = false;
  if (!trusted) {
    // A change of a person's own connectors is judged by what it did to the file; any other change may not touch another person's.
    const own = personal ? personalVerdict(before, after, actor, catalog, new Set(replacedRefs)) : null;
    ownKeys = own?.ownKeys === true;
    // The paths that add a connector (and mount it) are judged by the kind of the connector, not by `settings.write`.
    const additions = additionsOf(before, after, catalog);
    const code = codeChange(before, after, paths.filter((path) => path[0] === "code"), installationRefs(before));
    for (const capability of code.capabilities) capabilities.add(capability);
    problems.push(...code.problems);
    for (const path of paths.filter((path) => path[0] !== "code")) {
      const policy = policyFor(path);
      if (!policy.editable) problems.push({ path: pathToString(path), message: `${pathToString(path)} is set by the operator and is not changed from the head` });
      else if (own === null) for (const capability of additionCapabilities(path, additions, after) ?? [policy.capability]) capabilities.add(capability);
    }
    if (own !== null) for (const capability of own.capabilities) capabilities.add(capability);
    if (checked.length > 0) capabilities.add(CAPABILITY.write);
    // Who may not make this change is told so before anything else about it: no resolved address, no problem found in it, no schema message.
    authorize?.(capabilities, ownKeys);
    const managed = new Set([...managedRefs(before), ...managedRefs(after)]);
    const connectors = await connectorProblems(before, after, resolve, new Set(replacedRefs), catalog);
    if (connectors.needsCredentials && !ownKeys) capabilities.add(CAPABILITY.credentials);
    problems.push(...credentialProblems(before, after, managed), ...connectors.problems, ...fileReferenceProblems(paths, after));
    problems.push(...codeKeyProblems(before, after));
    problems.push(...secretProblems(before, after, { credentials: after.credentials, managed: new Set([...managed, ...codeRefsOf(after)]), editable: editableRefs(after), personal: refsOfPersonal(after, "", { others: true }), newRef: NEW_REF }));
    problems.push(...(own !== null ? own.problems : foreignProblems(before, after, actor)));
    problems.push(...outsideProblems(before, after));
    // The providers, their models and what may pick them. A reference to a provider or model that was never there is the schema's.
    if (paths.some((path) => ["models", "voices", "roles", "access"].includes(path[0]))) {
      const models = await modelProblems({ before, after, managed, newRef: NEW_REF, checkUrl: (url) => checkConnectorUrl(url, resolve), replaced: new Set(replacedRefs) });
      if (models.needsCredentials) capabilities.add(CAPABILITY.credentials);
      problems.push(...models.policy);
      modelIntegrity = models.integrity;
    }
  }
  // The credentials a change needs are known only once its connectors, repositories and providers were read; still before any of what was found is said.
  if (!trusted) authorize?.(capabilities, ownKeys);
  if (problems.length > 0) throw new ChangeError(problems.length === 1 ? problems[0].message : `${problems.length} things in this change are not allowed`, { code: "forbidden", status: 403, problems });
  // Whoever wrote it, a value that would add a line to an environment file is refused with the field named (the renderer refuses
  // it as well, for a hand edit).
  const lines = controlCharProblems(paths, after);
  if (lines.length > 0) throw new ChangeError(lines[0].message, { code: "invalid", status: 422, problems: lines });
  if (modelIntegrity.length > 0) throw new ChangeError(modelIntegrity[0].message, { code: "invalid", status: 422, problems: modelIntegrity });

  let tenant;
  try {
    tenant = parseTenantText(afterText, "tenant.yaml");
  } catch (err) {
    const issues = err.issues?.map((i) => ({ path: pathToString(i.path), message: i.message })) ?? [{ message: err.message }];
    throw new ChangeError(`the result is not a valid configuration: ${issues[0].message}`, { code: "invalid", status: 422, problems: issues });
  }
  // Saved, such a file would not load (`loadTenant` refuses it too).
  const teams = teamsRefusalOf(tenant);
  if (teams) throw new ChangeError(teams, { code: "invalid", status: 422, problems: [{ path: "features.teams", message: teams }] });

  const agent = agentProblems(before, after);
  if (agent.length > 0) throw new ChangeError(agent[0].message, { code: "invalid", status: 422, problems: agent });

  // The sync that every apply runs refuses a server no voice mounts (`sync-agents.mjs`, "unreachable from every agent"), and
  // it runs after the head was already recreated: on 2026-10-20 a connector added here with no voice failed there and left
  // every voice of the head on empty agent ids. The same rule, here, refuses it before anything is saved.
  const unmounted = tenant.servers
    .map((server, index) => ({ server, index }))
    .filter(({ server }) => !tenant.voices.some((voice) => voice.servers.includes(server.name)))
    .map(({ server, index }) => ({ path: `servers[${index}]`, message: `the connector "${server.name}" is used by no agent: add it to an agent in the same change, or remove it` }));
  if (unmounted.length > 0) throw new ChangeError(unmounted[0].message, { code: "invalid", status: 422, problems: unmounted });

  // The palette's own rule: ink on its surface measures at least 4.5:1, light and dark.
  const low = [];
  for (const [name, entry] of Object.entries(tenant.brand?.palette ?? {})) {
    for (const [label, pair] of [["", entry], [" (dark)", entry.dark]]) {
      const ratio = contrastRatio(pair.fg, pair.bg);
      if (ratio < MIN_CONTRAST) low.push({ path: `brand.palette.${name}${label ? ".dark" : ""}`, message: `the ink on its surface measures ${ratio.toFixed(2)}:1${label}; it must be at least ${MIN_CONTRAST}:1` });
    }
  }
  if (low.length > 0) throw new ChangeError(low[0].message, { code: "invalid", status: 422, problems: low });

  // A file a change writes belongs to whichever field refers to it; a file nothing refers to takes its folder's class.
  const referrers = checked.map((file) => {
    const leaves = [];
    const walk = (node, path) => {
      if (node === file.path) leaves.push(path);
      else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, [...path, Array.isArray(node) ? Number(k) : k]);
    };
    walk(after, []);
    // A file a change takes away was named by what the file said before it (an undo of an image).
    if (file.bytes === null) walk(before, []);
    return leaves;
  });
  const folderClass = checked.filter((_, i) => referrers[i].length === 0).map((f) => (f.path.startsWith("prompts/") ? ["voices", 0, "prompt"] : ["brand"]));
  // The head reads the faces while it runs (`GET /v1/face`), so the avatar of a voice that wears one, or did, restarts nothing: at
  // most its still picture (the agent's, the picker's) is drawn and uploaded again.
  const faced = facedVoices(before, after);
  const classification = classify([...paths, ...referrers.flat(), ...folderClass].filter((path) => !(path[0] === "voices" && path[2] === "avatar" && faced.has(path[1]))));
  const pictures = [...faced].some((i) => stillOf(before.voices[i].avatar) !== stillOf(after.voices[i].avatar));
  // Only a Settings service serves the faces to a running head. A file changed without one (`veractl config import`, `undo`) reaches the
  // head in `TENANT_FACE`, which a render writes.
  const faceChanged = paths.some((path) => (path[0] === "brand" && path[1] === "faceStyle") || (path[0] === "voices" && path[2] === "avatar" && faced.has(path[1])));
  const restart = faceChanged && !tenant.features.settings ? CLASS_ORDER[Math.max(CLASS_ORDER.indexOf(classification.restart), CLASS_ORDER.indexOf("render"))] : classification.restart;

  const summary = paths.map((path) => {
    const field = fieldFor(path);
    const was = getAt(before, path);
    const now = getAt(after, path);
    return { path: pathToString(path), label: field?.label ?? null, group: field?.group ?? null, kind: was === undefined ? "added" : now === undefined ? "removed" : "changed", before: clip(was), after: clip(now) };
  });
  for (const file of checked) summary.push({ path: file.path, label: null, group: null, kind: file.bytes === null ? "removed" : "file", before: undefined, after: file.bytes === null ? undefined : `${file.bytes.length} bytes` });

  return { afterText, paths, summary, files: checked, capabilities: [...capabilities], ownKeys, restart, services: classification.services, pictures, tenant };
}
