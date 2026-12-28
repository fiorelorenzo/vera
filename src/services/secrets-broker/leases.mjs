// The secrets broker's engine. A caller asks for a key it holds a grant on and gets a LEASE: a handle, bound to the caller, that lets it read the key's value
// for a bounded time and that can be revoked. The value is never in the lease and never in a file of the caller's: it is read from its sealed store by `use`, each time,
// for a lease that is still alive, and handed to the caller that holds the lease and to nobody else.
//
//   caller    who asks. Two kinds, each proved to the broker in its own way (`server.mjs`):
//               machine  a paired machine, for its person: `{ kind: "machine", machine, person }`, asserted by the Settings service, which the head's relay reached with the machine's key.
//               job      a sandbox job: `{ kind: "job", job, person, allowed }`, built from the job's own token, which names the keys the job may ask for.
//             The sandbox egress service (`src/services/sandbox-egress`) leases for a person's sandbox runs as `{ kind: "job", job, person, via: "egress" }`, asserted by a service that holds the
//             broker's key, judged as the surface `sandbox` and never as a job's token (it names no keys of its own, so what it may lease is what the grants give that person's sandbox). It is the only
//             caller that may lease a key that says `inject` (`secret-schema.mjs`), only for one of the hosts that key names; a job asking for itself is refused such a key.
//             Any other kind, a coding agent's `run` included, is refused: dispatch no longer holds leases.
//   grant     decided by `secret-schema.mjs` (`granted`) on what the tenant file says AT EACH USE, not when the lease was made: a grant taken away ends the lease at its next use. A machine
//             is the surface `machine:<id>`; a job is the surface `sandbox`.
//   lease     `issue` (bounded: `TTL`), `use` (the value; audited each time), `release` (the holder gives it back), `revoke` (an operator, or the end of a job, ends any), `sweep` (ends and
//             records the leases that ran out). A lease that ended is never revived; a caller asks again, and is judged again.
//   asking    a grant whose `mode` is `ask` lends the key only against an APPROVAL: the person's yes to this one lease (`once`, which the caller that was asked uses once, within
//             minutes) or a STANDING one for one key and one scope (a host or a repository), which any lease of that person for that key and scope uses until it expires after 30 days or is
//             withdrawn. Without one the issue is a 409 `approval_required`; asking the person is the caller's service's job (the chat's card), which then records the yes here.
//   cloud     a key of type `aws` is never handed out: a use of its lease is the STS credentials the broker minted from it just then (`sts.mjs`), for the lease's length (15 minutes at least, which STS cannot go under),
//             and a lease that ended, was revoked or ran out is refused before anything is minted, so the end of a run stops the minting. What was minted lives out its own clock.
//   access    `access` says, from the audit chain, who held which key and when, for as long as the chain goes back: the Settings Access views read it. It never holds a value.
//   audit     every issue, use, release, revoke and expiry is an entry of the broker's own keyed chain (`src/services/settings/audit.mjs`), a refusal too, and no answer is given if its entry
//             cannot be written. An entry names the key, the caller, the lease and what happened, never the value.
import { createHash, randomBytes } from "node:crypto";
import { MACHINE_ID, MAX_JOB_SECRETS, MAX_JOB_TTL, RUN_ID, SECRET_NAME, asksFirst, granted, grantMode, machineSurface, typedSecrets, visible } from "../../secrets/secret-schema.mjs";
import { STS_MIN_SECONDS, parseAwsSecret } from "../../secrets/aws-secret.mjs";
import { normalizeEmail, rolesOf } from "../../tenant/capabilities.mjs";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { withheldReason } from "../settings/secret-withheld.mjs";
import { fieldReplacer } from "../../erasure/forget.mjs";

/** How long a lease lives, in seconds, by who holds it: the default it is given, and the most a caller may ask for. A caller asks again when its lease ends. */
export const TTL = Object.freeze({
  machine: Object.freeze({ default: 120, max: 600 }),
  job: Object.freeze({ default: 300, max: 900 }),
});
/** The most leases one caller may hold at once. */
export const MAX_ACTIVE = 32;
/** How long a standing approval lasts, and how long a yes to one lease waits to be used. */
export const STANDING_DAYS = 30;
export const STANDING_MS = STANDING_DAYS * 24 * 60 * 60_000;
export const ONCE_MS = 5 * 60_000;
export const APPROVAL_ID = /^ap_[0-9a-f]{24}$/;
/** A scope: the one host or the one repository a lease is for, `host:prod.example.com` or `repo:owner/name`. */
const SCOPE = /^(?:host:[A-Za-z0-9][A-Za-z0-9.:-]{0,189}|repo:[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9_.-]{1,100})?)$/;

const fail = (status, code, message) => new BrokerError(status, code, message);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
export const LEASE_ID = /^ls_[0-9a-f]{24}$/;

/** What each kind of caller is, as the grants see it: the surface a read is made from. */
const SURFACE = { machine: (caller) => machineSurface(caller.machine), job: () => "sandbox" };

/** The caller as the engine uses it, or a 400. `job` callers are built by `jobCaller`, never from a request body. */
function callerOf(raw, { allowJob = false } = {}) {
  const kind = raw?.kind;
  if (kind === "run") throw fail(400, "invalid", "a run is no caller of the broker any more: dispatch holds no leases, a caller is a machine or a job");
  if (kind !== "machine" && !(kind === "job" && (allowJob || raw.via === "egress"))) throw fail(400, "invalid", "caller.kind is machine or job");
  const person = normalizeEmail(raw.person);
  if (!EMAIL.test(person)) throw fail(400, "invalid", "caller.person is an email address");
  if (kind === "machine") {
    if (typeof raw.machine !== "string" || !MACHINE_ID.test(raw.machine)) throw fail(400, "invalid", "caller.machine is a machine id");
    return { kind, person, machine: raw.machine };
  }
  if (raw.via !== undefined) {
    if (raw.via !== "egress") throw fail(400, "invalid", "caller.via is egress or absent");
    if (typeof raw.job !== "string" || !RUN_ID.test(raw.job)) throw fail(400, "invalid", "caller.job is a job id");
    return { kind, person, job: raw.job, allowed: [], via: "egress" };
  }
  return { kind, person, job: raw.job, allowed: raw.allowed ?? [] };
}

const principalOf = (caller) =>
  caller.kind === "machine" ? `machine:${caller.machine}:${caller.person}` : `job:${caller.job}:${caller.person}${caller.via ? `:${caller.via}` : ""}`;

/** What a lease says about who holds it: for the audit and the list, never a credential. */
const holderOf = (caller) => ({ kind: caller.kind, person: caller.person, ...(caller.machine ? { machine: caller.machine } : {}), ...(caller.via ? { via: caller.via } : {}), ...(caller.job ? { job: caller.job } : {}) });

/** `host` or `host:port` as an injected key's host is written. */
const hostText = ({ host, port }) => (port === 443 ? host : `${host}:${port}`);

const iso = (ms) => new Date(ms).toISOString();

/** `scope` as the engine keeps it, null for none, or a 400. A host is lower case. */
function scopeOf(scope) {
  if (scope === undefined || scope === null) return null;
  if (typeof scope !== "string" || !SCOPE.test(scope)) throw fail(400, "invalid", "scope is host:<name> or repo:<owner/name>");
  return scope.startsWith("host:") ? scope.toLowerCase() : scope;
}

/**
 * @param {{
 *   current: () => Promise<{ tenant: object | null, config: object }>,
 *   read: (tenant: object, entry: object) => string | null,
 *   audit: ReturnType<typeof import("../settings/audit.mjs").openAudit>,
 *   ledger: ReturnType<typeof import("./ledger.mjs").openLedger>,
 *   now?: () => number,
 *   mint: ReturnType<typeof import("./sts.mjs").createStsMinter>,
 * }} deps `read` opens a key's sealed value (null when none is set, throws when it does not open); the broker is the only caller of it. `mint` exchanges an `aws` key for STS credentials.
 */
export function createBroker({ current, read, audit, ledger, now = Date.now, mint }) {
  const stateOf = (lease) => (lease.endedAt ? lease.endReason : now() >= lease.expiresAt ? "expired" : "active");

  function view(lease) {
    const state = stateOf(lease);
    return {
      id: lease.id,
      name: lease.name,
      type: lease.type,
      path: lease.path,
      holder: lease.holder,
      issuedAt: iso(lease.issuedAt),
      expiresAt: iso(lease.expiresAt),
      state,
      ...(lease.endedAt ? { endedAt: iso(lease.endedAt) } : {}),
      ...(lease.endNote ? { reason: lease.endNote } : {}),
      uses: lease.uses,
      lastUsedAt: lease.lastUsedAt ? iso(lease.lastUsedAt) : null,
      ...(lease.scope ? { scope: lease.scope } : {}),
      ...(lease.approval ? { approval: lease.approval } : {}),
    };
  }

  const approvalState = (approval) => (approval.endedAt ? approval.endReason : now() >= approval.expiresAt ? "expired" : "active");

  function approvalView(approval) {
    return {
      id: approval.id,
      kind: approval.kind,
      secret: approval.secret,
      scope: approval.scope,
      person: approval.person,
      state: approvalState(approval),
      createdAt: iso(approval.createdAt),
      expiresAt: iso(approval.expiresAt),
      ...(approval.endedAt ? { endedAt: iso(approval.endedAt) } : {}),
      uses: approval.uses,
      lastUsedAt: approval.lastUsedAt ? iso(approval.lastUsedAt) : null,
      by: approval.by,
    };
  }

  function endApproval(approval, reason) {
    ledger.patchApproval(approval.id, { endedAt: now(), endReason: reason });
  }

  /** An entry that must be written before the answer: a failure to write it fails the call. */
  const record = (event) => audit.record(event);

  async function load(action, actor) {
    const { tenant, config } = await current();
    if (tenant === null) {
      record({ actor, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail(409, "broken", "the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`");
    }
    return { tenant, config };
  }

  /** The grant context of a caller: who, in which roles, from where. */
  const contextOf = (tenant, caller) => ({ person: caller.person, roles: rolesOf(tenant, caller.person).names, surface: SURFACE[caller.kind](caller)});

  /**
   * The entry a caller may lease, or a refusal: a name that does not exist, one the caller is not granted and one a job did not list all say the same thing, so a caller learns of no key it
   * does not hold. `why` is for the audit only.
   */
  function entryFor(tenant, config, caller, name) {
    const entry = typedSecrets(tenant.secrets).get(name);
    const deny = (why, status, code, message) => ({ why, error: fail(status, code, message) });
    if (entry === undefined) return deny("no such secret", 404, "not_found", "there is no such key for this caller");
    if (caller.kind === "job" && caller.via !== "egress" && !caller.allowed.includes(name)) return deny("not named by the job's token", 404, "not_found", "there is no such key for this caller");
    if (!granted(entry, contextOf(tenant, caller))) return deny("not granted", 404, "not_found", "there is no such key for this caller");
    const why = withheldReason(tenant, config, entry);
    if (why !== null) return deny("withheld", 403, "forbidden", why);
    // An injected key is the egress proxy's: it adds the key to the requests of a sandbox to its hosts, and nothing else of theirs ever holds it.
    if (caller.via === "egress" && entry.inject === null) return deny("not an injected key", 404, "not_found", "there is no such key for this caller");
    if (caller.kind !== "machine" && caller.via !== "egress" && entry.inject !== null) {
      return deny("delivered by the egress proxy only", 403, "egress_only", `this key is added to the sandbox's requests to ${entry.inject.hosts.map(hostText).join(", ")} by its egress proxy: it is never given to the sandbox, so call the API without it`);
    }
    return { entry };
  }

  const refuse = (caller, action, target, found, extra = {}) => {
    record({ actor: { email: caller.person }, action, target, outcome: "denied", detail: { ...holderOf(caller), reason: found.why, ...extra } });
    return found.error;
  };

  /** Opens the value; a key with none set and one that does not open are told apart, and each is a recorded failure. */
  function valueOf(tenant, caller, action, name, entry, extra) {
    let value;
    try {
      value = read(tenant, entry);
    } catch {
      record({ actor: { email: caller.person }, action, target: name, outcome: "failed", detail: { ...holderOf(caller), reason: "the stored value does not open", ...extra } });
      throw fail(500, "unreadable", "the stored value does not open with this installation's key; the operator sets it again");
    }
    if (value === null) {
      record({ actor: { email: caller.person }, action, target: name, outcome: "failed", detail: { ...holderOf(caller), reason: "no value is set", ...extra } });
      throw fail(409, "not_set", "this key has no value yet");
    }
    return value;
  }

  /** The parsed value of an `aws` key, or a recorded failure: a value that is not one is the operator's to set again. */
  function awsKeyOf(caller, action, name, value, extra) {
    try {
      return parseAwsSecret(value);
    } catch (err) {
      record({ actor: { email: caller.person }, action, target: name, outcome: "failed", detail: { ...holderOf(caller), reason: `the stored value is not a usable aws key: ${err.message}`, ...extra } });
      throw fail(500, "unreadable", "the stored value of this aws key is not usable; the operator sets it again");
    }
  }

  /** How long the credentials of a lease on `key` live: what was asked, at most the key's own length, and never under what STS can issue. The lease is as long as they are. */
  const awsSeconds = (key, asked) => Math.max(STS_MIN_SECONDS, Math.min(asked ?? key.durationSeconds, key.durationSeconds));

  /** The credentials STS makes from `key` for the lease `id`, `seconds` long; a failure is a recorded one and the key never appears in it. */
  async function minted(caller, action, name, key, { id, seconds }, extra = {}) {
    try {
      return await mint(key, { durationSeconds: seconds, sessionName: `vera-${id}` });
    } catch (err) {
      const reason = err instanceof BrokerError ? err.message : "the credentials could not be made";
      record({ actor: { email: caller.person }, action, target: name, outcome: "failed", detail: { ...holderOf(caller), lease: id, reason, ...extra } });
      throw err instanceof BrokerError ? err : fail(502, "mint_failed", reason);
    }
  }

  function end(lease, reason, note, extra = {}) {
    ledger.patchLease(lease.id, { endedAt: now(), endReason: reason, ...(note ? { endNote: note } : {}), ...extra });
  }

  /** Records the leases that ran out and marks them ended. Returns how many. */
  function sweep() {
    let count = 0;
    for (const lease of ledger.leases()) {
      if (lease.endedAt || now() < lease.expiresAt) continue;
      record({ actor: { email: lease.holder.person }, action: "lease.expire", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, uses: lease.uses } });
      end(lease, "expired");
      count += 1;
    }
    for (const approval of ledger.approvals()) {
      if (approval.endedAt || now() < approval.expiresAt) continue;
      record({ actor: { email: approval.person }, action: "approval.expire", target: approval.secret, outcome: "ok", detail: { approval: approval.id, kind: approval.kind, scope: approval.scope, uses: approval.uses } });
      endApproval(approval, "expired");
    }
    return count;
  }

  /** The approval a lease of `caller` on `name` for `scope` may use: its own yes to this one lease first, else a standing one of its person. Null when there is none. */
  function approvalFor(caller, name, scope) {
    const principal = principalOf(caller);
    const open = ledger.approvals().filter((approval) => approval.secret === name && !approval.endedAt && now() < approval.expiresAt);
    return open.find((approval) => approval.kind === "once" && approval.principal === principal && approval.scope === scope) ?? (scope === null ? undefined : open.find((approval) => approval.kind === "standing" && approval.person === caller.person && approval.scope === scope)) ?? null;
  }

  /** A lease of this caller that is alive, or the refusal. A lease of another caller is `not found`, the same as one that never existed. */
  function ownLease(caller, id, action) {
    const lease = LEASE_ID.test(String(id)) ? ledger.lease(id) : null;
    if (lease === null || lease.principal !== principalOf(caller)) {
      record({ actor: { email: caller.person }, action, target: null, outcome: "denied", detail: { ...holderOf(caller), reason: lease === null ? "no such lease" : "not this caller's lease" } });
      throw fail(404, "not_found", "there is no such lease for this caller");
    }
    return lease;
  }

  function alive(caller, action, lease) {
    if (!lease.endedAt && now() >= lease.expiresAt) {
      record({ actor: { email: lease.holder.person }, action: "lease.expire", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, uses: lease.uses } });
      end(lease, "expired");
    }
    if (lease.endedAt) {
      record({ actor: { email: caller.person }, action, target: lease.name, outcome: "denied", detail: { ...holderOf(caller), lease: lease.id, reason: `the lease ended (${lease.endReason})` } });
      throw fail(409, "lease_ended", `this lease ended (${lease.endReason}): ask for a new one`);
    }
  }

  const checkName = (name) => {
    if (typeof name !== "string" || !SECRET_NAME.test(name)) throw fail(400, "invalid", "a secret is named in lowercase letters, digits and hyphens, starting with a letter");
  };

  const api = {
    sweep,

    /**
     * The keys a caller may ask a lease for: `[{ name, type, kind, note, path }]`, never a value. A job is shown only the keys its token names.
     * @returns {Promise<{ secrets: object[] }>}
     */
    async grants(raw, { allowJob = false } = {}) {
      const caller = callerOf(raw, { allowJob });
      const { tenant, config } = await load("lease.grants", { email: caller.person });
      const secrets = [...typedSecrets(tenant.secrets)]
        // A key the egress proxy adds is listed to the sandbox that has it (it says `inject`), though the sandbox cannot lease it.
        .filter(([name]) => {
          const found = entryFor(tenant, config, caller, name);
          return found.error === undefined || found.error.code === "egress_only";
        })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, entry]) => ({ name, type: entry.type, note: entry.note, path: entry.path, ...(entry.inject ? { inject: { hosts: entry.inject.hosts.map(hostText), header: entry.inject.header, prefix: entry.inject.prefix } } : {}) }));
      return { secrets };
    },

    /**
     * A lease on `name` for the caller, `ttlSec` long (at most the kind's maximum). With `reveal`, the value too, in the same answer: for a caller that uses it at once and holds the
     * lease only so that it can be ended (a machine's command), which records the issue and the first use.
     */
    async issue(raw, { secret: name, ttlSec, reveal = false, scope: askedScope, allowJob = false } = {}) {
      const caller = callerOf(raw, { allowJob });
      checkName(name);
      const scope = scopeOf(askedScope);
      const limits = TTL[caller.kind];
      if (ttlSec !== undefined && (!Number.isInteger(ttlSec) || ttlSec < 1)) throw fail(400, "invalid", "ttlSec is a whole number of seconds, at least 1");
      const { tenant, config } = await load("lease.issue", { email: caller.person });
      const found = entryFor(tenant, config, caller, name);
      if (found.error) throw refuse(caller, "lease.issue", name, found);
      const { entry } = found;
      if (caller.via === "egress") {
        const named = scope?.startsWith("host:") ? scope.slice(5) : null;
        if (named === null || !entry.inject.hosts.some(({ host }) => host === named)) {
          record({ actor: { email: caller.person }, action: "lease.issue", target: name, outcome: "denied", detail: { ...holderOf(caller), reason: "not a host of this injected key", ...(scope ? { scope } : {}) } });
          throw fail(403, "egress_only", `this key is for ${entry.inject.hosts.map(hostText).join(", ")}: ask for a lease with scope host:<one of them>`);
        }
      }
      const principal = principalOf(caller);
      sweep();
      // A grant that asks first lends against an approval and against nothing else.
      const approval = grantMode(entry, contextOf(tenant, caller)) === "ask" ? approvalFor(caller, name, scope) : undefined;
      if (approval === null) {
        record({ actor: { email: caller.person }, action: "lease.issue", target: name, outcome: "denied", detail: { ...holderOf(caller), reason: "asks first", ...(scope ? { scope } : {}) } });
        throw fail(409, "approval_required", "this key asks the person first: there is no approval for it yet");
      }
      if (ledger.leases().filter((lease) => lease.principal === principal && stateOf(lease) === "active").length >= MAX_ACTIVE) {
        record({ actor: { email: caller.person }, action: "lease.issue", target: name, outcome: "denied", detail: { ...holderOf(caller), reason: "too many leases held" } });
        throw fail(429, "too_many", `this caller holds ${MAX_ACTIVE} leases already: release some, or wait for them to end`);
      }
      // Proved readable now, so a key that is not set or does not open is a refusal here and not a surprise at its first use.
      const value = valueOf(tenant, caller, "lease.issue", name, entry, {});
      const cloud = entry.type === "aws" ? awsKeyOf(caller, "lease.issue", name, value, {}) : null;
      const ttl = cloud ? awsSeconds(cloud, ttlSec) : Math.min(ttlSec ?? limits.default, limits.max);
      const issuedAt = now();
      const id = `ls_${randomBytes(12).toString("hex")}`;
      const lease = {
        id,
        name,
        type: entry.type,
        path: entry.path,
        principal,
        holder: holderOf(caller),
        issuedAt,
        expiresAt: issuedAt + ttl * 1000,
        uses: 0,
        lastUsedAt: null,
        ...(scope ? { scope } : {}),
        ...(approval ? { approval: { kind: approval.kind, id: approval.id } } : {}),
      };
      // The entry first: a lease that cannot be recorded is not given.
      record({ actor: { email: caller.person }, action: "lease.issue", target: name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, ttl, ...(scope ? { scope } : {}), ...(approval ? { approval: approval.kind, approvalId: approval.id } : {}) } });
      if (approval?.kind === "once") endApproval(approval, "used");
      if (approval?.kind === "standing") ledger.patchApproval(approval.id, { uses: approval.uses + 1, lastUsedAt: now() });
      ledger.putLease(lease);
      if (!reveal) return { lease: view(lease) };
      // The checks above and their effects (the approval used, the lease recorded) are all done before the first await, so concurrent issues each see the other's: one approval serves one lease, and the
      // cap counts the leases still being made. An aws key is exchanged for credentials after that; a refusal from AWS ends the lease again, and a lease that ended meanwhile (the run's end, a revoke, a release)
      // delivers nothing.
      let made = null;
      if (cloud) {
        try {
          made = await minted(caller, "lease.issue", name, cloud, { id, seconds: ttl }, { ttl });
        } catch (err) {
          if (!ledger.lease(id).endedAt) {
            record({ actor: { email: caller.person }, action: "lease.revoke", target: name, outcome: "ok", detail: { ...lease.holder, lease: id, by: "mint failed", uses: 0 } });
            end(ledger.lease(id), "revoked", "the credentials could not be made");
          }
          throw err;
        }
        alive(caller, "lease.use", ledger.lease(id));
      }
      record({ actor: { email: caller.person }, action: "lease.use", target: name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, ...(made ? { sts: { mode: made.mode, expiration: made.expiration } } : {}) } });
      ledger.patchLease(lease.id, { uses: 1, lastUsedAt: now() });
      return { lease: view(ledger.lease(lease.id)), name, type: entry.type, path: entry.path, value: made ? made.value : value };
    },

    /** The value of a lease that is alive, for the caller that holds it. The grant is judged again, on the tenant file as it is now. */
    async use(raw, id, { allowJob = false } = {}) {
      const caller = callerOf(raw, { allowJob });
      const lease = ownLease(caller, id, "lease.use");
      alive(caller, "lease.use", lease);
      const { tenant, config } = await load("lease.use", { email: caller.person });
      const found = entryFor(tenant, config, caller, lease.name);
      if (found.error) {
        end(lease, "revoked", "the grant no longer holds");
        record({ actor: { email: caller.person }, action: "lease.revoke", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, by: "grant withdrawn" } });
        throw refuse(caller, "lease.use", lease.name, found, { lease: lease.id });
      }
      const stored = valueOf(tenant, caller, "lease.use", lease.name, found.entry, { lease: lease.id });
      // An aws key's lease hands out what STS makes from it now, for as long as the lease was made for; the lease being alive and the grant holding were judged above, so an ended one mints nothing.
      const cloud = found.entry.type === "aws" ? awsKeyOf(caller, "lease.use", lease.name, stored, { lease: lease.id }) : null;
      const made = cloud ? await minted(caller, "lease.use", lease.name, cloud, { id: lease.id, seconds: Math.round((lease.expiresAt - lease.issuedAt) / 1000) }) : null;
      // The lease may have been given back, revoked or run out while STS was answering: what was made is then not delivered, and the count of uses comes from the record as it is now.
      const fresh = ledger.lease(lease.id);
      alive(caller, "lease.use", fresh);
      record({ actor: { email: caller.person }, action: "lease.use", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, ...(lease.scope ? { scope: lease.scope } : {}), ...(made ? { sts: { mode: made.mode, expiration: made.expiration } } : {}) } });
      const after = ledger.patchLease(lease.id, { uses: fresh.uses + 1, lastUsedAt: now() });
      return { lease: view(after), name: lease.name, type: found.entry.type, path: found.entry.path, value: made ? made.value : stored };
    },

    /** The holder gives its lease back. A lease already over is fine: the caller wanted it ended. */
    async release(raw, id, { allowJob = false } = {}) {
      const caller = callerOf(raw, { allowJob });
      const lease = ownLease(caller, id, "lease.release");
      if (!lease.endedAt) {
        record({ actor: { email: caller.person }, action: "lease.release", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, uses: lease.uses } });
        end(lease, "released");
      }
      return { lease: view(ledger.lease(lease.id)) };
    },

    /**
     * Ends every live lease that matches `filter` (`{ id }`, or any of `machine`, `person`, `job`, `secret`): the operator's revoke, a job's end, a machine taken out.
     * `by` names who or what did it, for the audit (`{ email?, label }`). Returns how many it ended.
     */
    async revoke(filter = {}, by = {}) {
      const keys = ["id", "machine", "person", "job", "secret"].filter((key) => filter[key] !== undefined);
      if (keys.length === 0) throw fail(400, "invalid", "say which leases: id, machine, person, job or secret");
      const wanted = { ...filter, ...(filter.person ? { person: normalizeEmail(filter.person) } : {}) };
      const match = (lease) =>
        (wanted.id === undefined || lease.id === wanted.id) &&
        (wanted.machine === undefined || lease.holder.machine === wanted.machine) &&
        (wanted.person === undefined || lease.holder.person === wanted.person) &&
        (wanted.job === undefined || lease.holder.job === wanted.job) &&
        (wanted.secret === undefined || lease.name === wanted.secret);
      const label = String(by.label ?? "operator").slice(0, 64);
      let count = 0;
      for (const lease of ledger.leases()) {
        if (lease.endedAt || !match(lease)) continue;
        // Over already by its clock: recorded as what it is, not as a revoke.
        if (now() >= lease.expiresAt) {
          sweep();
          continue;
        }
        record({ actor: by.email ? { email: by.email } : null, action: "lease.revoke", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, by: label, uses: lease.uses } });
        end(lease, "revoked", note(by));
        count += 1;
      }
      return { revoked: count };
    },

    /** The leases the broker knows, newest first, never a value: `{ leases }`. `state`: `active` for the live ones; `filter` as for `revoke`. */
    async list({ state, ...filter } = {}) {
      sweep();
      const leases = ledger
        .leases()
        .filter((lease) => (state === undefined || stateOf(lease) === state) && Object.entries(filter).every(([key, wanted]) => (key === "secret" ? lease.name === wanted : lease.holder[key] === wanted)))
        .sort((a, b) => b.issuedAt - a.issuedAt)
        .slice(0, 500)
        .map(view);
      return { leases };
    },

    /**
     * Records a person's yes to a lease, for the service that asked them. `kind: "once"` is for the one `caller` that was asked and waits `ONCE_MS` to use it; `kind: "standing"`
     * is for `person` and one `scope` (a host or a repository), lasts `STANDING_DAYS` and is used by every lease of that person for that key and scope; asking again renews it.
     * `by` names who answered (`{ email?, label }`). The key must be one the person holds.
     */
    async approve({ person, caller: rawCaller, secret: name, scope: askedScope, kind }, by = {}) {
      const who = normalizeEmail(person);
      if (!EMAIL.test(who)) throw fail(400, "invalid", "person is an email address");
      if (kind !== "once" && kind !== "standing") throw fail(400, "invalid", "kind is once or standing");
      checkName(name);
      const scope = scopeOf(askedScope);
      if (kind === "standing" && scope === null) throw fail(400, "invalid", "a standing approval is for one host or one repository: say scope");
      let principal = null;
      if (kind === "once") {
        const caller = callerOf(rawCaller, { allowJob: true });
        if (caller.person !== who) throw fail(400, "invalid", "the caller is not the person");
        principal = principalOf(caller);
      }
      const { tenant, config } = await load("approval.grant", { email: who });
      const roles = rolesOf(tenant, who);
      const entry = typedSecrets(tenant.secrets).get(name);
      if (entry === undefined || !visible(entry, { email: who, roles: roles.names, admin: roles.kind === "admin" })) {
        record({ actor: { email: who }, action: "approval.grant", target: name, outcome: "denied", detail: { kind, reason: "no such secret, or not this person's" } });
        throw fail(404, "not_found", "there is no such key for this person");
      }
      const why = withheldReason(tenant, config, entry);
      if (why !== null) throw fail(403, "forbidden", why);
      // There is nothing to approve on a key no grant asks about, and an approval that nothing will use is only a leftover.
      const asks = kind === "once" ? grantMode(entry, contextOf(tenant, callerOf(rawCaller, { allowJob: true }))) === "ask" : asksFirst(entry);
      if (!asks) throw fail(409, "not_asked", "this key does not ask first for this caller, so there is nothing to approve");
      sweep();
      const label = String(by.label ?? "service").slice(0, 64);
      const open = ledger.approvals().find((approval) => kind === "standing" && approval.kind === "standing" && approval.person === who && approval.secret === name && approval.scope === scope && !approval.endedAt && now() < approval.expiresAt);
      const at = now();
      const approval = open ?? { id: `ap_${randomBytes(12).toString("hex")}`, kind, secret: name, scope, person: who, principal, createdAt: at, uses: 0, lastUsedAt: null, by: label };
      approval.expiresAt = at + (kind === "standing" ? STANDING_MS : ONCE_MS);
      record({ actor: { email: who }, action: "approval.grant", target: name, outcome: "ok", detail: { approval: approval.id, kind, ...(scope ? { scope } : {}), renewed: open !== undefined, by: label } });
      ledger.putApproval(approval);
      return { approval: approvalView(approval) };
    },

    /** The approvals the broker holds, newest first, never a value: `{ approvals }`. `state`: `active`; `person`, `secret` and `kind` narrow it. */
    async approvals({ state, person, secret, kind } = {}) {
      sweep();
      const approvals = ledger
        .approvals()
        .filter((approval) => (state === undefined || approvalState(approval) === state) && (person === undefined || approval.person === normalizeEmail(person)) && (secret === undefined || approval.secret === secret) && (kind === undefined || approval.kind === kind))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(approvalView);
      return { approvals };
    },

    /** Takes an approval back. Every lease that was lent under a standing one ends with it, so the next lease asks. `by`: `{ email?, label }`. */
    async withdraw(id, by = {}) {
      const approval = APPROVAL_ID.test(String(id)) ? ledger.approval(id) : null;
      if (approval === null) throw fail(404, "not_found", "there is no such approval");
      sweep();
      const label = String(by.label ?? "service").slice(0, 64);
      if (!approval.endedAt) {
        record({ actor: by.email ? { email: by.email } : null, action: "approval.withdraw", target: approval.secret, outcome: "ok", detail: { approval: approval.id, kind: approval.kind, ...(approval.scope ? { scope: approval.scope } : {}), by: label } });
        endApproval(approval, "withdrawn");
        for (const lease of ledger.leases()) {
          if (lease.endedAt || lease.approval?.id !== id || now() >= lease.expiresAt) continue;
          record({ actor: by.email ? { email: by.email } : null, action: "lease.revoke", target: lease.name, outcome: "ok", detail: { ...lease.holder, lease: lease.id, by: "approval withdrawn", uses: lease.uses } });
          end(lease, "revoked", "the approval it was lent under was withdrawn");
        }
      }
      return { approval: approvalView(ledger.approval(id)) };
    },

    /**
     * A person being erased (`../../erasure`): their live leases are revoked and their approvals withdrawn, their records leave the ledger, and the
     * audit chain keeps what happened under an opaque id (`replace`).
     */
    async forget({ addresses, userId, opaque }) {
      const who = Array.isArray(addresses) ? addresses.map(normalizeEmail) : null;
      if (!who || !who.every((address) => EMAIL.test(address)) || typeof userId !== "string" || typeof opaque !== "string" || !/^erased-[0-9a-f]{12}$/.test(opaque)) throw fail(400, "invalid", "say whom to forget: addresses, userId and opaque");
      sweep();
      const theirs = new Set(who);
      for (const lease of ledger.leases()) if (!lease.endedAt && theirs.has(lease.holder.person)) end(lease, "revoked", "the person was erased");
      for (const approval of ledger.approvals()) if (!approval.endedAt && theirs.has(approval.person)) endApproval(approval, "withdrawn");
      const records = who.reduce((sum, address) => sum + ledger.forget(address), 0);
      return { records, entries: audit.redact(fieldReplacer({ userId, addresses: who, opaque })) };
    },

    /**
     * Who held which key and when, from the audit chain, for as long as it goes back (the ledger keeps a day): one row per lease (`id`, `secret`, `holder`, `issuedAt`, `endedAt`, `endReason`,
     * `uses`, `lastUsedAt`, `scope`, `approval`, `state`) and one per refusal (`refused: true`, with its reason), newest first, narrowed by `secret`, `person` (the holder) and `since` (an ISO
     * time), at most `limit` (200 by default, 1,000 at most). Never a value: the chain holds none (`../../secrets/secret-access.mjs` counts the rows).
     */
    async access({ secret, person, since, limit = 200 } = {}) {
      sweep();
      const from = since === undefined ? 0 : Date.parse(since);
      if (Number.isNaN(from)) throw fail(400, "invalid", "since is an ISO time");
      const most = Math.min(Math.max(Number.isInteger(limit) ? limit : 200, 1), 1000);
      const who = person === undefined ? undefined : normalizeEmail(person);
      const holderFrom = (detail) => ({ kind: detail.kind, person: detail.person, ...(detail.machine ? { machine: detail.machine } : {}), ...(detail.via ? { via: detail.via } : {}), ...(detail.job ? { job: detail.job } : {}) });
      const rows = new Map();
      const refusals = [];
      for (const entry of audit.list({ limit: Number.MAX_SAFE_INTEGER }).reverse()) {
        const d = entry.detail ?? {};
        if (!entry.action.startsWith("lease.") || typeof entry.target !== "string" || typeof d.person !== "string") continue;
        if (entry.outcome !== "ok") {
          if ((entry.action === "lease.issue" || entry.action === "lease.use") && Date.parse(entry.at) >= from) refusals.push({ id: null, refused: true, secret: entry.target, holder: holderFrom(d), at: entry.at, action: entry.action, reason: d.reason ?? entry.outcome });
          continue;
        }
        if (typeof d.lease !== "string") continue;
        let row = rows.get(d.lease);
        if (entry.action === "lease.issue") {
          row = { id: d.lease, secret: entry.target, holder: holderFrom(d), issuedAt: entry.at, endedAt: null, endReason: null, endedBy: null, uses: 0, lastUsedAt: null, ...(d.scope ? { scope: d.scope } : {}), ...(d.approval ? { approval: { kind: d.approval, id: d.approvalId } } : {}) };
          rows.set(d.lease, row);
        } else if (row) {
          if (entry.action === "lease.use") {
            row.uses += 1;
            row.lastUsedAt = entry.at;
          } else if (!row.endedAt) {
            row.endedAt = entry.at;
            row.endReason = { "lease.release": "released", "lease.revoke": "revoked", "lease.expire": "expired" }[entry.action];
            row.endedBy = entry.action === "lease.revoke" ? String(d.by ?? "operator") : null;
          }
        }
      }
      const all = [...rows.values(), ...refusals]
        .filter((row) => Date.parse(row.issuedAt ?? row.at) >= from && (secret === undefined || row.secret === secret) && (who === undefined || row.holder.person === who))
        .map((row) => (row.refused ? row : { ...row, state: row.endedAt ? row.endReason : "active" }))
        .sort((a, b) => Date.parse(b.issuedAt ?? b.at) - Date.parse(a.issuedAt ?? a.at));
      return { rows: all.slice(0, most), truncated: all.length > most };
    },

    /**
     * A token for one sandbox job of `person`: it names the keys the job may ask for (`secrets`) and lives `ttlSec` (at most `MAX_JOB_TTL`). What the job may lease is still judged by the grants,
     * for `surface: sandbox`; the token only narrows it. The token is returned once and kept as a hash, and it names only the keys the person's sandbox is granted (`granted`): the rest of the
     * names come back as `injected` (keys the egress proxy adds to requests, with their hosts, which are never leased to code) and `refused` (not granted, not the person's, not there, withheld),
     * so the minter learns what it needs to refuse a run and never has to redeem the token to find out. A token is redeemable only through the sandbox's lease relay (`jobCaller`), never alone.
     * A job id is minted once: an ended or expired record is not written over.
     */
    async mintJob({ person, job, secrets, ttlSec = TTL.job.default }, by = {}) {
      const who = normalizeEmail(person);
      if (!EMAIL.test(who)) throw fail(400, "invalid", "person is an email address");
      if (typeof job !== "string" || !RUN_ID.test(job)) throw fail(400, "invalid", "job is an id: letters, digits, . _ -");
      if (!Array.isArray(secrets) || secrets.length === 0 || secrets.length > MAX_JOB_SECRETS || secrets.some((name) => typeof name !== "string" || !SECRET_NAME.test(name))) {
        throw fail(400, "invalid", `secrets names 1 to ${MAX_JOB_SECRETS} keys`);
      }
      if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > MAX_JOB_TTL) throw fail(400, "invalid", `ttlSec is 1 to ${MAX_JOB_TTL}`);
      if (ledger.job(job)) throw fail(409, "conflict", "this job id was minted already: a job id is used once");
      const { tenant, config } = await load("job.mint", { email: who });
      const names = [...new Set(secrets)].sort();
      const asked = { kind: "job", job, person: who, allowed: names };
      const granted = [];
      const injected = [];
      const refused = [];
      for (const name of names) {
        const found = entryFor(tenant, config, asked, name);
        if (found.error === undefined) granted.push(name);
        else if (found.error.code === "egress_only") injected.push({ name, hosts: typedSecrets(tenant.secrets).get(name).inject.hosts.map(hostText) });
        else refused.push(name);
      }
      const token = `jt_${randomBytes(32).toString("hex")}`;
      const issuedAt = now();
      const record_ = { job, person: who, secrets: granted, hash: sha256(token), issuedAt, expiresAt: issuedAt + ttlSec * 1000 };
      record({ actor: { email: who }, action: "job.mint", target: job, outcome: "ok", detail: { job, names: granted, ...(injected.length ? { injected: injected.map((i) => i.name) } : {}), ...(refused.length ? { refused } : {}), ttl: ttlSec, by: String(by.label ?? "service").slice(0, 64) } });
      ledger.putJob(record_);
      return { token, job, expiresAt: iso(record_.expiresAt), secrets: granted, granted, injected, refused };
    },

    /**
     * The caller a job token stands for, or null when the token is unknown, ended or over, or is the token of a person other than `person`. `person` is who owns the socket the token came in on,
     * said by the sandbox egress service (`http.mjs`): a token is redeemed only there, and only by the person whose sandbox it was minted for.
     */
    jobCaller(token, person) {
      if (typeof token !== "string" || !/^jt_[0-9a-f]{64}$/.test(token)) return null;
      const job = ledger.jobByHash(sha256(token));
      if (!job || job.endedAt || now() >= job.expiresAt || normalizeEmail(person) !== job.person) return null;
      return { kind: "job", job: job.job, person: job.person, allowed: job.secrets };
    },

    /** Ends every live job token whose id starts with `prefix` (but not those of `except`), and the leases they hold: what a workspace service that died leaves behind. Returns how many tokens it ended. */
    async revokeJobs({ prefix, except = [] }, by = {}) {
      if (typeof prefix !== "string" || prefix === "" || !Array.isArray(except)) throw fail(400, "invalid", "prefix is a job id prefix");
      let count = 0;
      for (const have of ledger.jobs()) {
        if (!have.job.startsWith(prefix) || have.endedAt || except.includes(have.job)) continue;
        await api.revokeJob(have.job, by);
        count += 1;
      }
      return { revoked: count };
    },

    /** Ends a job's token and every lease it holds: the job finished, or an operator ended it. */
    async revokeJob(job, by = {}) {
      const have = ledger.job(job);
      if (!have) throw fail(404, "not_found", "there is no such job");
      if (!have.endedAt) {
        record({ actor: by.email ? { email: by.email } : null, action: "job.revoke", target: job, outcome: "ok", detail: { job, by: String(by.label ?? "service").slice(0, 64) } });
        ledger.patchJob(job, { endedAt: now() });
      }
      return api.revoke({ job }, by);
    },
  };

  /** What an operator's revoke tells the holder when it asks again. */
  function note(by) {
    return by.label ? `ended by ${String(by.label).slice(0, 64)}` : undefined;
  }

  return api;
}
