// One schema for every secret Vera holds. A secret is an entry with a TYPE (what it is), an owner CLASS (personal to one person, or shared by
// role) and GRANTS (who may read it, from where). This file is that schema and nothing else: pure, no I/O. The tenant file's `secrets:` section is read
// through it (`src/tenant/tenant.mjs`), the Settings service resolves every read and every list through it (`src/services/settings/secrets.mjs`), and the
// index of every secret the installation holds (`secret-index.mjs`) records the same entry shape.
//
// Type. What the value is, which decides how it may be delivered and typed: `token` (one line), `env` (a whole .env file), `ssh-key` (a private key),
// `dsn` (a connection string), `cloud` (cloud credentials: a JSON or ini text), `aws` (an AWS access key that is only ever exchanged for short-lived STS credentials, `aws-secret.mjs`) and `file`
// (any other file). A fixed set of types is HELD, never declared:
// the entries the installation makes for itself and adopts into the index (`github-app`, `github-token`, `hosted-account`).
//
// Class. `personal`: the entry belongs to its `owner` and to nobody else. Not an administrator, whatever they hold: they are not shown its name, and cannot
// read, change or grant it, exactly as a personal connector is (docs/develop/head/settings.md, "The Connections page"). `shared`: the entry belongs to the
// roles it names (`roles`); the people of those roles and the administrators see it, and only the people of those roles may read it.
//
// Grant. One object whose present fields must ALL match the request: `person` (an email), `role` (a role name), `surface` (where the read is made from:
// `machine:<id>` for a paired machine, and later the sandbox or a container), `run` (one assignment's id), and `mode`, which is not a condition but what a matching grant
// requires: `auto` (the default) lends the key at once, `ask` asks the person first. A key a paired machine reads has the grant
// `{ surface: machine:<id> }`: on a personal entry the class already limits it to the owner, so the machine AND the person must match.
//
// Read-only. A `dsn` may say `readOnly: true`: the connection string is for a role that cannot write. A sandbox run is lent such a DSN at once, and a DSN that is not marked asks first for a run, whatever
// its grant says (`grantMode`): a run's write access to a database is the person's yes, never a default.
//
// Injection. A `token` may say `inject: { hosts, header, prefix? }`: it is then delivered to a run only by the run's egress proxy (`src/shared/egress-proxy.mjs`), which adds
// `header: <prefix><value>` to the requests the run makes to those hosts and to no others, so the run uses the key without ever holding it. A run itself cannot lease such a key (the broker refuses it);
// a paired machine's read is not changed.
import { isIP } from "node:net";
import { z } from "zod";

export const SECRET_NAME = /^[a-z][a-z0-9-]{0,62}$/;
export const MACHINE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** What a grant names as the place a read is made from: a kind, and for a machine its id. */
export const SURFACE = /^[a-z][a-z0-9-]{0,23}(:[a-z0-9][a-z0-9-]{0,39})?$/;
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The most keys a sandbox job's token may name. */
export const MAX_JOB_SECRETS = 16;
/** The longest a job's token lives, in seconds: the longest a sandbox run may last (`workspace.jobs.timeoutSeconds`, at most 1800) and a little more, since the token ends with the run. A lease the job holds is still short (`TTL.job` of the broker). */
export const MAX_JOB_TTL = 1830;

/** What a person or the tenant file may declare. */
export const SECRET_TYPES = Object.freeze(["token", "env", "ssh-key", "dsn", "cloud", "aws", "file"]);
/** What the installation holds for itself and adopts into the index: never declared in the tenant file. */
export const HELD_TYPES = Object.freeze(["github-app", "github-token", "hosted-account"]);
export const ENTRY_TYPES = Object.freeze([...SECRET_TYPES, ...HELD_TYPES]);
export const SECRET_CLASSES = Object.freeze(["personal", "shared"]);
/** The types whose value has several lines. */
export const MULTILINE_TYPES = Object.freeze(new Set(["env", "ssh-key", "cloud", "aws", "file"]));

const normalizeEmail = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");
const lowerEmail = z.string().email().refine((email) => email === email.toLowerCase(), "must be lowercase");

/** A host an injected key is for: a lower-case DNS name with at least one dot, optionally `:port` (443 when none). No address literal, no wildcard: the proxy makes one certificate per host named. */
export const INJECT_HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)(?::([0-9]{1,5}))?$/;
/** The headers an injected key can never be put in: they frame the request or belong to the proxy hop. */
const INJECT_HEADER_FORBIDDEN = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive", "expect", "proxy-authorization", "proxy-authenticate", "proxy-connection"]);
export const MAX_INJECT_HOSTS = 8;

/** `{ host, port }` of one entry of `inject.hosts`, or null when it is not one. */
export function injectHostOf(entry) {
  const m = INJECT_HOST.exec(String(entry));
  if (!m || isIP(m[1]) !== 0) return null;
  const port = m[4] === undefined ? 443 : Number(m[4]);
  return port >= 1 && port <= 65535 ? { host: m[1], port } : null;
}

export const InjectSchema = z
  .object({
    hosts: z.array(z.string().refine((entry) => injectHostOf(entry) !== null, "must be a host name in lower case, with at least one dot, and optionally :port")).min(1).max(MAX_INJECT_HOSTS),
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/, "must be a header name: letters, digits and hyphens")
      .refine((name) => !INJECT_HEADER_FORBIDDEN.has(name.toLowerCase()), "is a header that frames the request and cannot carry a key"),
    prefix: z.string().max(32).regex(/^[\x20-\x7e]*$/, "must be printable ASCII").optional(),
  })
  .strict();

/** What a grant requires before it lends the key: nothing (`auto`), or the person's yes first (`ask`). */
export const GRANT_MODES = Object.freeze(["auto", "ask"]);

export const machineSurface = (machineId) => `machine:${machineId}`;

export const GrantSchema = z
  .object({
    person: lowerEmail.optional(),
    role: z.string().min(1).optional(),
    surface: z.string().regex(SURFACE, "must be a surface: a kind in lowercase letters, then, for a machine, :<machine id>").optional(),
    run: z.string().regex(RUN_ID, "must be a run id").optional(),
    mode: z.enum(GRANT_MODES).optional(),
  })
  .strict()
  .refine((grant) => ["person", "role", "surface", "run"].some((field) => grant[field] !== undefined), "a grant names at least one of person, role, surface and run");

/** The shape of one entry of the tenant file's `secrets:` section. `type` is `token` and `class` is `personal` when they are not said; an entry with no `grants` is read by nobody. */
export const SecretSchema = z
  .object({
    credential: z.string().min(1).optional(),
    file: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    note: z.string().min(1).optional(),
    owner: lowerEmail.optional(),
    type: z.enum(SECRET_TYPES).optional(),
    class: z.enum(SECRET_CLASSES).optional(),
    roles: z.array(z.string().min(1)).optional(),
    grants: z.array(GrantSchema).optional(),
    inject: InjectSchema.optional(),
    readOnly: z.boolean().optional(),
  })
  .strict();

/** The class of an entry of `secrets:`: personal unless it says it is shared. */
export const classOf = (secret) => secret?.class ?? "personal";

/** The type of an entry of `secrets:`: what it says, else `token`. */
export const typeOf = (secret) => secret?.type ?? "token";

/** The injection of an entry as `{ hosts: [{ host, port }], header, prefix }`, or null for a key that is not injected. */
function injectOf(inject) {
  if (!inject) return null;
  return { hosts: [...new Set(inject.hosts)].map(injectHostOf).filter(Boolean), header: inject.header, prefix: inject.prefix ?? "" };
}

/**
 * One entry of `secrets:` as the typed entry every reader works with.
 * @returns {{ name: string, type: string, class: "personal"|"shared", owner: string|null, roles: string[], grants: object[], path: string|null, note: string|null, credential: string|null, file: string|null, readOnly: boolean, inject: { hosts: { host: string, port: number }[], header: string, prefix: string }|null }}
 */
export function entryOf(name, secret) {
  const owner = normalizeEmail(secret?.owner);
  return {
    name,
    type: typeOf(secret),
    class: classOf(secret),
    owner: owner === "" ? null : owner,
    roles: [...(secret?.roles ?? [])],
    grants: (secret?.grants ?? []).map((grant) => ({ ...grant, ...(grant.person ? { person: normalizeEmail(grant.person) } : {}) })),
    path: secret?.path ?? null,
    note: secret?.note ?? null,
    credential: secret?.credential ?? null,
    file: secret?.file ?? null,
    readOnly: secret?.readOnly === true,
    inject: injectOf(secret?.inject),
  };
}

/** Every entry of a tenant's `secrets:` as typed entries, by name. */
export const typedSecrets = (secrets) => new Map(Object.entries(secrets ?? {}).map(([name, secret]) => [name, entryOf(name, secret)]));

/** The grants of an entry that a read made with `context` meets: the class decides first (a personal entry is its owner's alone, a shared one its roles'), then every field a grant names must match. */
function matching(entry, { person = "", roles = [], surface, run } = {}) {
  const who = normalizeEmail(person);
  if (who === "") return [];
  if (entry.class === "personal") {
    if (entry.owner === null || who !== entry.owner) return [];
  } else if (!entry.roles.some((role) => roles.includes(role))) {
    return [];
  }
  return entry.grants.filter(
    (grant) =>
      (grant.person === undefined || normalizeEmail(grant.person) === who) &&
      // A role's grant counts only where the key names that role: with several roles, one could name the key and another the grant.
      (grant.role === undefined || (entry.roles.includes(grant.role) && roles.includes(grant.role))) &&
      (grant.surface === undefined || grant.surface === surface) &&
      (grant.run === undefined || grant.run === run),
  );
}

/** Whether a read made with `context` (`{ person, roles, surface, run }`) is granted. */
export const granted = (entry, context) => matching(entry, context).length > 0;

/**
 * How a granted read is lent: `null` when it is not granted, `auto` when some grant that meets it lends the key at once, `ask` when every grant that meets it asks first. A grant with no `mode`
 * is `auto`, so every key held before modes existed lends as it did.
 */
export function grantMode(entry, context) {
  const found = matching(entry, context);
  if (found.length === 0) return null;
  if (writableDsnForRun(entry, context?.surface)) return "ask";
  return found.some((grant) => grant.mode !== "ask") ? "auto" : "ask";
}

/** A connection string that is not marked `readOnly`, read from the sandbox: the one read that asks whatever the grant says. */
const writableDsnForRun = (entry, surface) => entry.type === "dsn" && entry.readOnly !== true && surface === "sandbox";

/** Whether some read of the entry asks first: a grant with `mode: ask`, or a writable DSN a grant lets the sandbox read. What a standing approval is possible for. */
export const asksFirst = (entry) =>
  entry.grants.some((grant) => grant.mode === "ask") || (entry.type === "dsn" && entry.readOnly !== true && entry.grants.some((grant) => grant.surface === undefined || grant.surface === "sandbox"));

/** Whether `viewer` (`{ email, roles, admin }`) may see that the entry exists. A personal entry is its owner's alone, an administrator included. */
export function visible(entry, { email = "", roles = [], admin = false } = {}) {
  if (entry.class === "personal") return entry.owner !== null && normalizeEmail(email) === entry.owner;
  return admin || entry.roles.some((role) => roles.includes(role));
}

/**
 * What is wrong with one entry of `secrets:`, as `{ path, message }` where `path` is relative to `["secrets", name]`. `credentialRefs` is the tenant's
 * credentials, `roleNames` the roles it declares.
 */
export function entryProblems(name, secret, { credentialRefs, roleNames }) {
  const problems = [];
  const at = (...rest) => rest;
  if ((secret.credential === undefined) === (secret.file === undefined)) problems.push({ path: at(), message: `secret "${name}" names exactly one of credential (an entry of credentials) and file (a sealed file of its own)` });
  if (secret.credential !== undefined && !credentialRefs.has(secret.credential)) problems.push({ path: at("credential"), message: `secret "${name}" uses credential "${secret.credential}", which is not in credentials` });
  if (secret.file !== undefined && (secret.file.split(/[\\/]+/).includes("..") || secret.file.startsWith("/") || secret.file.startsWith("~"))) {
    problems.push({ path: at("file"), message: `secret "${name}" file "${secret.file}" must be a relative path under the credentials folder, with no ".."` });
  }
  const type = typeOf(secret);
  if (secret.path !== undefined && type !== "env") problems.push({ path: at("path"), message: `secret "${name}" has a path but is not of type env: only an env value is written to a file` });
  if (secret.path !== undefined && !/^(~\/|\/)/.test(secret.path)) problems.push({ path: at("path"), message: `secret "${name}" path must be absolute or start with ~/` });
  if (secret.readOnly !== undefined && type !== "dsn") problems.push({ path: at("readOnly"), message: `secret "${name}" is marked readOnly but its type is ${type}: only a dsn (a connection string) says whether it can write` });
  if (secret.inject !== undefined) {
    if (type !== "token") problems.push({ path: at("inject"), message: `secret "${name}" is injected but its type is ${type}: only a token (one line) is put in a header` });
    if (new Set(secret.inject.hosts).size !== secret.inject.hosts.length) problems.push({ path: at("inject", "hosts"), message: `secret "${name}" lists an injected host twice` });
  }
  if (classOf(secret) === "personal") {
    if (secret.owner === undefined) problems.push({ path: at("owner"), message: `secret "${name}" is personal, so it names its owner` });
    if (secret.roles !== undefined) problems.push({ path: at("roles"), message: `secret "${name}" is personal: roles belong to a shared secret (class: shared)` });
    for (const grant of secret.grants ?? []) {
      if (grant.role !== undefined) problems.push({ path: at("grants"), message: `secret "${name}" is personal: a grant to a role would hand it to people who are not its owner` });
      if (grant.person !== undefined && grant.person !== secret.owner) problems.push({ path: at("grants"), message: `secret "${name}" is personal: a grant names its owner or nobody` });
    }
  } else {
    if ((secret.roles ?? []).length === 0) problems.push({ path: at("roles"), message: `secret "${name}" is shared, so it names the roles that hold it` });
    for (const role of secret.roles ?? []) if (!roleNames.has(role)) problems.push({ path: at("roles"), message: `secret "${name}" is shared with "${role}", which is not a role of this tenant (or the built-in "admin" or "member")` });
    for (const grant of secret.grants ?? []) if (grant.role !== undefined && !roleNames.has(grant.role)) problems.push({ path: at("grants"), message: `secret "${name}" grants to "${grant.role}", which is not a role of this tenant` });
  }
  return problems;
}
