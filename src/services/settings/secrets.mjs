// The keys a paired machine reads through the head, and the only code that hands a stored value back to anyone.
//
// A key a machine may read is declared in the tenant file's `secrets:` section by name (`src/tenant/tenant.mjs`): it points at one of the
// installation's credentials (`credential`, so the connector and the machine read one value) or at a sealed file of its own (`file`, bound to
// `<tenant>/secrets/<name>` by the vault's additional authenticated data), and says who may read it and from where. This reverses, for
// `secrets:` alone, the rule that no route carries a value back (docs/develop/decisions.md, 2026-12-01).
//
//   - `lease` (and `read`, the same thing under the route older clients call) asks the secrets broker (`src/services/secrets-broker`) for a short LEASE on the key, for a machine and
//     the person whose identity signed the request, and returns the value the broker hands back with the lease's id and end. This service never opens a sealed value to
//     give it on: the broker is the only reader, judges the grant (the key's grants, personal keys of others, what is withheld) at every lease and use, and writes
//     its own audit entry for each; this service adds its own entry (`secret.read`: the name, the machine, the person and the lease, never the value). A name that does not
//     exist and one that is not granted look the same to the caller. `release` gives the lease back when the command that read it ended.
//   - `list` is the Settings area's view: names, notes, grants, whether a value is set and when it was last read. `listFor` is a machine's own list:
//     the names it may read.
//   - `access`, `approvals` and `withdrawApproval` are the Access views and the standing approvals of Settings: who held which key and when, from the broker's access
//     record; the approvals a person gave for a key that asks first; and taking one back. Never a value. A person sees their own rows and their own approvals whoever they are;
//     whoever reads settings also sees the rows and approvals of every key they may see, so a personal key of someone else is not there for an administrator.
//   - `put` sets a value, and makes the name when it is new, owned by the caller and granted to the machine that asked. It takes `secrets.write`.
//
// Every key is a typed entry (`src/secrets/secret-schema.mjs`): its type, its class (personal to its owner, or shared by role) and its grants.
// A key a paired machine read before is read as one grant per machine for its owner, so no tenant file changed. A personal key is invisible to everyone
// but its owner: an administrator is not shown its name, and cannot read, set or grant it.
//
// A key the installation itself needs (`managedRefs`) and the key of a person's own connector are never given to a machine, whoever names them.
import { readFileSync, statSync } from "node:fs";
import { MAX_CREDENTIAL_BYTES, writeFileAtomic, writeVaultCredential } from "../../secrets/vault.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { secretAad, secretFilePath } from "../../secrets/secret-files.mjs";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { summarize } from "../../secrets/secret-access.mjs";
import { MACHINE_ID, MULTILINE_TYPES, SECRET_NAME, SECRET_TYPES, asksFirst, granted, machineSurface, typedSecrets, visible } from "../../secrets/secret-schema.mjs";
import { awsSecretProblem } from "../../secrets/aws-secret.mjs";
import { normalizeEmail, rolesOf } from "../../tenant/capabilities.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";
import { secretFileOf } from "./secret-rules.mjs";
import { withheldReason } from "./secret-withheld.mjs";

const MACHINE_PREFIX = machineSurface("");
const MAX_NOTE = 200;
/** How long a lease a machine reads a key under lives when the machine does not ask for another time (the broker bounds the most). */
const READ_TTL_SEC = 60;

const fail = (message, code, status) => new ChangeError(message, { code, status });

/**
 * @param {{ current: () => Promise<{ tenant: object | null, config: object }>, can: Function, audit: object, credentials: ReturnType<import("./credentials.mjs").createCredentials>, change: Function, stateFile: string, broker: ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, env?: NodeJS.ProcessEnv }} options
 * `change` is the service's own (`settings.mjs`), which a new name and a credential-backed value go through; `stateFile` keeps when each key was last read; `reindex` brings the
 * index of every secret (`secret-census.mjs`) up to date once a key is made; `broker` is the secrets broker's client (or the engine itself, which has the same methods).
 */
export function createSecrets({ current, can, audit, credentials, change, stateFile, broker, reindex = async () => {}, env = process.env }) {
  const dirOf = () => installClientsDir(env);

  /** A sealed file's path, or null when it would leave the tenant's credentials folder. Used to seal and to say whether a value is set: never to read one. */
  const fileOf = (tenant, secret) => secretFilePath(tenant, secret, dirOf());
  const aadOf = (tenant, name) => secretAad(tenant.id, name);
  /** The caller's account beside their address, when the key being written is their own: their secrets' key then goes by both. */
  const ownIdentity = (entry, caller) => (entry?.class === "personal" && normalizeEmail(entry.owner ?? "") === normalizeEmail(caller.email) ? { userId: caller.userId, email: normalizeEmail(caller.email) } : undefined);

  function reads() {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8"));
    } catch {
      return {};
    }
  }

  function noteRead(name, info) {
    try {
      writeFileAtomic(stateFile, JSON.stringify({ ...reads(), [name]: info }));
    } catch {
      // The audit trail is the record; this is only what the list shows as "last read".
    }
  }

  /** The roles a person holds in this tenant, as a grant names them, and whether they administer it. */
  const holdsOf = (tenant, email) => {
    const { names, kind } = rolesOf(tenant, email);
    return { email, roles: names, admin: kind === "admin" };
  };
  const entriesOf = (tenant) => [...typedSecrets(tenant.secrets)].sort(([a], [b]) => a.localeCompare(b));
  const machinesOf = (entry) => [...new Set(entry.grants.filter((grant) => grant.surface?.startsWith(MACHINE_PREFIX)).map((grant) => grant.surface.slice(MACHINE_PREFIX.length)))];

  const isObject = (body) => body !== null && typeof body === "object" && !Array.isArray(body);

  function broken(caller, action) {
    audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
    return fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
  }

  function needWrite(caller, tenant, action, target) {
    if (tenant === null) throw broken(caller, action);
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY.secrets)) {
      audit.record({ actor: caller, action, target, outcome: "denied", detail: { capability: CAPABILITY.secrets } });
      throw fail(`this account does not hold ${CAPABILITY.secrets}`, "forbidden", 403);
    }
  }

  function checkName(name) {
    if (typeof name !== "string" || !SECRET_NAME.test(name)) throw fail("a secret is named in lowercase letters, digits and hyphens, starting with a letter", "invalid", 400);
  }

  function checkMachine(machineId) {
    if (typeof machineId !== "string" || !MACHINE_ID.test(machineId)) throw fail("a machine id is lowercase letters, digits and hyphens", "invalid", 400);
  }

  /** The Settings area's view: never a value. */
  async function list(caller) {
    const { tenant } = await current();
    if (tenant === null) throw broken(caller, "secret.list");
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY.read)) {
      audit.record({ actor: caller, action: "secret.list", outcome: "denied", detail: { capability: CAPABILITY.read } });
      throw fail(`this account does not hold ${CAPABILITY.read}`, "forbidden", 403);
    }
    const state = reads();
    const credentialRows = new Map(credentials.list(tenant).map((row) => [row.ref, row]));
    const viewer = holdsOf(tenant, caller.email);
    const secrets = entriesOf(tenant).filter(([, secret]) => visible(secret, viewer)).map(([name, secret]) => {
      let set = false;
      let updatedAt = null;
      if (typeof secret.credential === "string") {
        const row = credentialRows.get(secret.credential);
        set = row?.set === true;
        updatedAt = row?.updatedAt ?? null;
      } else {
        const file = fileOf(tenant, secret);
        try {
          const stat = file === null ? null : statSync(file);
          set = stat !== null && stat.size > 0;
          updatedAt = stat ? stat.mtime.toISOString() : null;
        } catch {
          set = false;
        }
      }
      return {
        name,
        note: secret.note,
        type: secret.type,
        class: secret.class,
        path: secret.path,
        readOnly: secret.readOnly,
        owner: secret.owner,
        roles: secret.roles,
        source: typeof secret.credential === "string" ? "credential" : "file",
        credential: secret.credential,
        machines: machinesOf(secret),
        grants: secret.grants,
        set,
        updatedAt,
        lastRead: state[name] ?? null,
      };
    });
    return { secrets };
  }

  /** The caller of the broker for a machine of a person. */
  const machineCaller = (machineId, email) => ({ kind: "machine", machine: machineId, person: email });

  /** What the broker refused, in this service's own words and statuses (the head's relay passes 400, 403, 404, 409, 413, 422 and 429 on, and turns the rest into "unavailable"). */
  const refusal = (err) => (err instanceof BrokerError ? fail(err.message, err.code, err.status) : err);

  /** The names a machine of the caller may lease: `{ secrets: [{ name, type, note, path }] }`. No capability: the grant on each key is the rule, and the broker judges it. */
  async function listFor(caller, machineId) {
    checkMachine(machineId);
    const { tenant } = await current();
    if (tenant === null || !caller?.email) return { secrets: [] };
    return await broker.grants(machineCaller(machineId, caller.email)).catch((err) => {
      throw refusal(err);
    });
  }

  const clip = (value) => String(value ?? "").slice(0, 64);
  /** Why the broker refused, for this service's audit entry: its own words about a missing key and one not granted are the same sentence on purpose, so the entry says what the code says. */
  const REASON = { not_found: "no such secret, or not granted", unreadable: "the stored value does not open", not_set: "no value is set", forbidden: "withheld", unavailable: "the broker does not answer" };
  const reasonOf = (err) => REASON[err.code] ?? err.message.slice(0, 120);

  /** The checks every request from a machine for a person goes through before the broker is asked: the shape, and that the person is the one the request is signed for. */
  async function machineRequest(caller, action, name, body) {
    const { tenant } = await current();
    if (tenant === null) throw broken(caller, action);
    const { machineId, owner } = isObject(body) ? body : {};
    const deny = (reason, code, status, message) => {
      audit.record({ actor: caller, action, target: clip(name), outcome: "denied", detail: { machine: clip(machineId), person: caller?.email ?? null, reason } });
      return fail(message, code, status);
    };
    if (!isObject(body)) throw deny("malformed request", "invalid", 400, "send { machineId, owner } as a JSON object");
    if (name !== null && (typeof name !== "string" || !SECRET_NAME.test(name))) throw deny("malformed request", "invalid", 400, "a secret is named in lowercase letters, digits and hyphens, starting with a letter");
    if (typeof machineId !== "string" || !MACHINE_ID.test(machineId)) throw deny("malformed request", "invalid", 400, "a machine id is lowercase letters, digits and hyphens");
    if (typeof owner !== "string" || !caller?.email || normalizeEmail(owner) !== normalizeEmail(caller.email)) {
      throw deny("owner differs from the signed identity", "forbidden", 403, "the person is not the one the request is signed for");
    }
    if (body.ttlSec !== undefined && (!Number.isInteger(body.ttlSec) || body.ttlSec < 1)) throw deny("malformed request", "invalid", 400, "ttlSec is a whole number of seconds, at least 1");
    return { machineId, person: caller.email };
  }

  /**
   * A lease on a key for a machine of the caller, with the value the broker hands back: `{ name, type, path, value, lease: { id, expiresAt } }`. The broker judges the grant
   * and writes its own entry; this service writes `secret.read` (never the value) and is not answered if it cannot. `body`: `{ machineId, owner, ttlSec? }`.
   */
  async function lease(caller, name, body = {}) {
    const action = "secret.read";
    const { machineId, person } = await machineRequest(caller, action, name, body);
    let answer;
    try {
      answer = await broker.issue(machineCaller(machineId, person), { secret: name, ttlSec: body.ttlSec ?? READ_TTL_SEC, reveal: true });
    } catch (err) {
      if (!(err instanceof BrokerError)) throw err;
      audit.record({ actor: caller, action, target: name, outcome: err.status === 403 || err.status === 404 ? "denied" : "failed", detail: { machine: machineId, person, reason: reasonOf(err) } });
      throw refusal(err);
    }
    // The entry comes first: a read that cannot be recorded is not answered.
    const entry = audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { machine: machineId, person, lease: answer.lease.id } });
    noteRead(name, { at: entry.at, machine: machineId, person });
    return { name, type: answer.type, path: answer.path, value: answer.value, lease: { id: answer.lease.id, expiresAt: answer.lease.expiresAt } };
  }

  /**
   * Records the person's yes, given to the question the head raised for this key, with the broker: one lease, for this machine alone.
   * `body`: `{ machineId, owner }`.
   */
  async function approve(caller, name, body = {}) {
    const action = "approval.grant";
    const { machineId, person } = await machineRequest(caller, action, name, body);
    try {
      await broker.approve({ person, caller: machineCaller(machineId, person), secret: name, kind: "once" }, { label: "machine question", email: person });
    } catch (err) {
      if (!(err instanceof BrokerError)) throw err;
      audit.record({ actor: caller, action, target: name, outcome: "failed", detail: { machine: machineId, person, reason: reasonOf(err) } });
      throw refusal(err);
    }
    audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { machine: machineId, person, kind: "once" } });
    return { approved: true };
  }

  /** The machine gives a lease back when the command that read the key has ended: `body` is `{ machineId, owner }`. */
  async function release(caller, id, body = {}) {
    const action = "secret.release";
    const { machineId, person } = await machineRequest(caller, action, null, body);
    let answer;
    try {
      answer = await broker.release(machineCaller(machineId, person), id);
    } catch (err) {
      if (!(err instanceof BrokerError)) throw err;
      audit.record({ actor: caller, action, target: null, outcome: err.status === 404 ? "denied" : "failed", detail: { machine: machineId, person, lease: clip(id), reason: reasonOf(err) } });
      throw refusal(err);
    }
    audit.record({ actor: caller, action, target: answer.lease.name, outcome: "ok", detail: { machine: machineId, person, lease: answer.lease.id } });
    return { released: true, lease: { id: answer.lease.id, state: answer.lease.state } };
  }

  /** What the lease listing and a revoke let an administrator see: a lease of a key the viewer may not see (another person's personal key) is not there for them. */
  async function visibleLeases(caller, filter) {
    const { tenant } = await current();
    const viewer = holdsOf(tenant, caller.email);
    const entries = typedSecrets(tenant.secrets);
    const { leases } = await broker.list(filter).catch((err) => {
      throw refusal(err);
    });
    return leases.filter((row) => entries.has(row.name) && visible(entries.get(row.name), viewer));
  }

  /** The Settings area's view of the leases the broker holds: who holds which key and until when, never a value. `state`: `active` for the live ones. */
  async function leases(caller, { state } = {}) {
    const { tenant } = await current();
    if (tenant === null) throw broken(caller, "lease.list");
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY.read)) {
      audit.record({ actor: caller, action: "lease.list", outcome: "denied", detail: { capability: CAPABILITY.read } });
      throw fail(`this account does not hold ${CAPABILITY.read}`, "forbidden", 403);
    }
    return { leases: await visibleLeases(caller, state === undefined ? {} : { state }) };
  }

  /** An administrator ends a lease, wherever it is held. It takes `secrets.write`, like changing the key does; a key of someone else's that is personal is not there for them. */
  async function revokeLease(caller, id) {
    const action = "lease.revoke";
    const { tenant } = await current();
    needWrite(caller, tenant, action, clip(id));
    const found = (await visibleLeases(caller, {})).find((row) => row.id === id);
    if (found === undefined) {
      audit.record({ actor: caller, action, target: clip(id), outcome: "denied", detail: { reason: "no such lease" } });
      throw fail("there is no such lease", "not_found", 404);
    }
    const answer = await broker.revoke({ id }, { label: "settings", email: caller.email }).catch((err) => {
      throw refusal(err);
    });
    audit.record({ actor: caller, action, target: found.name, outcome: "ok", detail: { lease: id, holder: found.holder.kind, revoked: answer.revoked } });
    return { revoked: answer.revoked };
  }

  /** Whether the caller reads settings, and what they hold: the one question every Access view asks first. */
  async function viewerOf(caller, action) {
    const { tenant } = await current();
    if (tenant === null) throw broken(caller, action);
    if (!caller?.email) throw fail("sign in first", "forbidden", 403);
    return { tenant, viewer: holdsOf(tenant, caller.email), reads: can(tenant, caller.email, CAPABILITY.read), entries: typedSecrets(tenant.secrets) };
  }

  /** Whether `person`'s row on `name` is the caller's to see: their own, or, for whoever reads settings, one on a key they may see. */
  const mayShow = ({ viewer, reads, entries }, person, name) => normalizeEmail(person) === normalizeEmail(viewer.email) || (reads && entries.has(name) && visible(entries.get(name), viewer));

  /**
   * Who held which key and when (the Access views): `{ rows, keys, summary: { secrets, people }, truncated }` from the broker's access record, never a value. `secret` and `person` narrow it to one
   * key or one person; `since` is an ISO time. Someone who does not read settings gets their own rows only, and asking for another person's is refused.
   */
  async function access(caller, { secret, person, since, limit } = {}) {
    const action = "access.read";
    const seen = await viewerOf(caller, action);
    if (!seen.reads && person !== undefined && normalizeEmail(person) !== normalizeEmail(caller.email)) {
      audit.record({ actor: caller, action, target: clip(secret), outcome: "denied", detail: { capability: CAPABILITY.read } });
      throw fail(`this account does not hold ${CAPABILITY.read}`, "forbidden", 403);
    }
    if (secret !== undefined && !SECRET_NAME.test(String(secret))) throw fail("a secret is named in lowercase letters, digits and hyphens, starting with a letter", "invalid", 400);
    const asked = { ...(secret === undefined ? {} : { secret }), ...(person === undefined ? {} : { person: normalizeEmail(person) }), ...(since === undefined ? {} : { since }), ...(limit === undefined ? {} : { limit }) };
    // A person who only reads their own is asked for theirs alone: the broker narrows before it counts.
    const answer = await broker.access(seen.reads ? asked : { ...asked, person: normalizeEmail(caller.email) }).catch((err) => {
      throw refusal(err);
    });
    const rows = answer.rows.filter((row) => mayShow(seen, row.holder.person, row.secret));
    // What each key is, for the views that name it: only for a key the caller may see (a row of their own on a key they no longer see has a name and nothing else).
    const keys = {};
    for (const name of new Set(rows.map((row) => row.secret))) {
      const entry = seen.entries.get(name);
      if (entry !== undefined && visible(entry, seen.viewer)) keys[name] = { type: entry.type, class: entry.class, asks: asksFirst(entry) };
    }
    return { rows, keys, summary: summarize(rows), truncated: answer.truncated };
  }

  /** The approvals the caller may see: the ones they gave, and for whoever reads settings those on keys they may see. `state`: `active`. */
  async function approvals(caller, { state } = {}) {
    const seen = await viewerOf(caller, "approval.list");
    const answer = await broker.approvals(state === undefined ? {} : { state }).catch((err) => {
      throw refusal(err);
    });
    return { approvals: answer.approvals.filter((row) => mayShow(seen, row.person, row.secret)) };
  }

  /**
   * Takes an approval back, which ends the leases lent under it, so the next lease asks. The person who gave it may, whoever they are; an administrator with `secrets.write` may for a key
   * they may see.
   */
  async function withdrawApproval(caller, id) {
    const action = "approval.withdraw";
    const seen = await viewerOf(caller, action);
    const found = (await broker.approvals().catch((err) => {
      throw refusal(err);
    })).approvals.find((row) => row.id === id && mayShow(seen, row.person, row.secret));
    const own = found !== undefined && normalizeEmail(found.person) === normalizeEmail(caller.email);
    if (found === undefined || (!own && !can(seen.tenant, caller.email, CAPABILITY.secrets))) {
      audit.record({ actor: caller, action, target: clip(id), outcome: "denied", detail: { reason: found === undefined ? "no such approval" : "not this person's, and no secrets.write" } });
      throw fail("there is no such approval", "not_found", 404);
    }
    const answer = await broker.withdraw(id, { label: "settings", email: caller.email }).catch((err) => {
      throw refusal(err);
    });
    audit.record({ actor: caller, action, target: found.secret, outcome: "ok", detail: { approval: id, kind: found.kind, scope: found.scope, person: found.person } });
    return { approval: answer.approval };
  }

  /** An aws key is checked as it is set, so a typo is told to the person who typed it and not to the run that leases it later; the sentence names a field, never the value. */
  function checkAws(bare, type) {
    const why = type === "aws" ? awsSecretProblem(bare) : null;
    if (why !== null) throw fail(`this is not an aws value: ${why}`, "invalid", 422);
    return bare;
  }

  function checkValue(value, type, secret) {
    if (secret && typeof secret.credential === "string") {
      const why = credentials.checkValue(value);
      if (why) throw fail(why, "invalid", 422);
      return checkAws(value.replace(/\r?\n$/, ""), type);
    }
    if (typeof value !== "string" || value.trim().length === 0) throw fail("send the value", "invalid", 422);
    if (Buffer.byteLength(value, "utf8") > MAX_CREDENTIAL_BYTES) throw fail(`a value is at most ${MAX_CREDENTIAL_BYTES / 1024} KB`, "too_large", 413);
    if (/\0/.test(value)) throw fail("a value has an unreadable character", "invalid", 422);
    const bare = value.replace(/\r?\n$/, "");
    if (!MULTILINE_TYPES.has(type) && /[\r\n]/.test(bare)) throw fail(`a value is one line; the types ${[...MULTILINE_TYPES].join(", ")} may have several`, "invalid", 422);
    return checkAws(bare, type);
  }

  /**
   * Sets the value of a key, making the name when it is new. `body`: `{ value, machineId?, note?, type?, roles?, path? }`. A name that exists keeps its note,
   * type, roles and path (those change through the configuration) and, when the request comes from a machine, must be granted to it; a personal key
   * of another person is not there for the caller. A new name is the caller's own (personal), or, with `roles`, shared by those roles, and is granted to the
   * machine that asked.
   */
  async function put(caller, name, body = {}) {
    const action = "secret.set";
    const { tenant, config } = await current();
    checkName(name);
    needWrite(caller, tenant, action, name);
    if (!isObject(body)) throw fail("send { value } as a JSON object", "invalid", 400);
    const { machineId } = body;
    if (machineId !== undefined) checkMachine(machineId);
    const existing = typedSecrets(tenant.secrets).get(name);
    if (existing !== undefined) {
      // Another person's personal key is not there for the caller, an administrator included: the same answer as for a name nobody made.
      if (!visible(existing, holdsOf(tenant, caller.email))) {
        audit.record({ actor: caller, action, target: name, outcome: "denied", detail: { machine: machineId ?? null, person: caller.email, reason: "not granted" } });
        throw fail("there is no such key", "not_found", 404);
      }
      if (["note", "type", "roles", "path"].some((field) => body[field] !== undefined)) throw fail("this name exists: its note, type, roles and path change through the configuration, not with a value", "conflict", 409);
      if (machineId !== undefined && !granted(existing, { person: caller.email, roles: holdsOf(tenant, caller.email).roles, surface: machineSurface(machineId) })) {
        audit.record({ actor: caller, action, target: name, outcome: "denied", detail: { machine: machineId, person: caller.email, reason: "not granted" } });
        throw fail("there is no such key for this machine", "not_found", 404);
      }
      const why = withheldReason(tenant, config, existing);
      if (why !== null) throw fail(why, "forbidden", 403);
      const value = checkValue(body.value, existing.type, existing);
      let result = {};
      if (typeof existing.credential === "string") {
        // One value, two uses: it goes through the credential's own rules (the connector's key, a job to apply it) and its own audit entry.
        result = await change(caller, { credentials: [{ ref: existing.credential, action: "set", value }] });
      } else {
        const file = fileOf(tenant, existing);
        if (file === null) throw fail("this secret's file is outside the credentials folder", "invalid", 422);
        writeVaultCredential(file, value, { aad: aadOf(tenant, name), tenant, env, also: ownIdentity(existing, caller) });
      }
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { machine: machineId ?? null, person: caller.email, created: false } });
      return { name, created: false, set: true, ...(result.job ? { job: result.job } : {}) };
    }
    if (body.type !== undefined && !SECRET_TYPES.includes(body.type)) throw fail(`type is one of ${SECRET_TYPES.join(", ")}`, "invalid", 422);
    const type = body.type ?? "token";
    if (body.roles !== undefined && (!Array.isArray(body.roles) || body.roles.length === 0 || body.roles.some((role) => typeof role !== "string" || role === ""))) throw fail("roles is the list of roles that hold a shared key", "invalid", 422);
    if (body.path !== undefined && (type !== "env" || typeof body.path !== "string" || !/^(~\/|\/)[^\0\r\n]{1,300}$/.test(body.path) || body.path.split("/").includes(".."))) {
      throw fail("path is for an env value, and is absolute or starts with ~/", "invalid", 422);
    }
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.length === 0 || body.note.length > MAX_NOTE || /[\r\n\0]/.test(body.note))) {
      throw fail(`note is one line of at most ${MAX_NOTE} characters`, "invalid", 422);
    }
    const value = checkValue(body.value, type, null);
    const entry = {
      file: secretFileOf(name),
      ...(type === "token" ? {} : { type }),
      ...(body.roles !== undefined ? { class: "shared", roles: body.roles } : {}),
      ...(body.path !== undefined ? { path: body.path } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      owner: normalizeEmail(caller.email),
      ...(machineId === undefined ? {} : { grants: [{ surface: machineSurface(machineId) }] }),
    };
    const guard = (now, verdict) => {
      if (now.config.secrets?.[name] !== undefined) throw fail("someone made this name meanwhile; send the value again", "conflict", 409);
      if (!verdict.paths.every((path) => path[0] === "secrets" && path[1] === name)) throw fail("a new key changes the secrets section and nothing else", "forbidden", 403);
    };
    const result = await change(caller, { ops: [{ op: "set", path: ["secrets", name], value: entry }] }, { internal: { action: "secret.create", guard } });
    const file = fileOf(tenant, entry);
    if (file === null) throw fail("this secret's file is outside the credentials folder", "invalid", 422);
    // Sealed for the owner the new entry names, which the file the change started from does not have yet.
    writeVaultCredential(file, value, { aad: aadOf(tenant, name), tenant: { ...tenant, secrets: { ...tenant.secrets, [name]: entry } }, env, also: ownIdentity(entry, caller) });
    // A failure to refresh the index is not a failure to make the key: the next start, or `veractl vault status`, makes it right.
    await reindex().catch(() => {});
    audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { machine: machineId ?? null, person: caller.email, created: true } });
    return { name, created: true, set: true, ...(result.job ? { job: result.job } : {}) };
  }

  return { list, listFor, read: lease, lease, approve, release, leases, revokeLease, access, approvals, withdrawApproval, put };
}
