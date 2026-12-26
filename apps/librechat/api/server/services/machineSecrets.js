/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: the keys").
 *
 * The keys a connected machine may read, served through the relay (`routes/machinesRemote.js`, `/secrets`). The head holds none of them: every call
 * goes to the Settings service (`src/services/settings/secrets.mjs`) as the person the machine's key names, with the machine's id, and the service has the
 * secrets broker (`packages/broker`) decide from the tenant file's `secrets:` section whether that machine and that person may read the key, and give it
 * as a short LEASE the machine gives back when its command ended. The Settings service writes the audit entry. A value is only ever
 * held in a local of the call that carries it: it is not logged, not cached and not kept, and the route answers `Cache-Control: no-store`.
 *
 * What the service refuses is relayed with its status and its code, upper-cased, and its own sentence (a sentence about a name or a rule, never a value).
 * A service that is not configured is a 404, one that does not answer or answers what is not expected is a 502.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { fetchAgain } = require('~/server/services/relayPipe');

const AUDIENCE = 'settings';
const SETTINGS_TIMEOUT_MS = 10_000;
/** The statuses the Settings service answers on purpose, relayed as they are; anything else it says is the head's 502. */
const RELAYED = new Set([400, 403, 404, 409, 413, 422, 429]);

/** The Settings service's address and key, read per call (the deployment's env, and a spec flips it), or null when the install has none. */
function settingsTarget() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' ? null : { base, key };
}

const unavailable = { status: 502, body: { code: 'SECRETS_UNAVAILABLE' } };

/**
 * One call to the Settings service for `user`: `{ status, body }` to send to the machine. `path` and `init` name the service's route; `expect` is the
 * status that carries the answer (a 201 for a new name is a success too).
 */
async function ask(user, path, init = {}) {
  /** A read and a short lease may be asked twice when the connection is cut before any answer; a write may not. */
  const call = init.again || (init.method ?? 'GET') === 'GET' ? fetchAgain : fetch;
  const target = settingsTarget();
  if (target === null || target.key === '') {
    return { status: 404, body: { code: 'SECRETS_NOT_CONFIGURED' } };
  }
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    logger.error('[machines] the Settings identity cannot be signed (VERA_IDENTITY_KEY)');
    return { status: 503, body: { code: 'SECRETS_UNAVAILABLE' } };
  }
  try {
    const answer = await call(`${target.base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${target.key}`,
        ...identity,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'error',
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    const body = await answer.json().catch(() => null);
    if (answer.ok && body !== null && typeof body === 'object') {
      return { status: answer.status, body };
    }
    if (RELAYED.has(answer.status) && body !== null && typeof body === 'object') {
      return {
        status: answer.status,
        body: {
          code: String(body.code ?? 'REFUSED')
            .toUpperCase()
            .slice(0, 40),
          ...(typeof body.message === 'string' ? { message: body.message.slice(0, 300) } : {}),
        },
      };
    }
    /** Only the status: a body of an unexpected answer is not copied anywhere. */
    logger.warn(`[machines] the Settings service answered ${answer.status} to the keys`);
    return unavailable;
  } catch (error) {
    logger.warn(
      `[machines] the Settings service did not answer the keys: ${error?.name ?? 'Error'}`,
    );
    return unavailable;
  }
}

/** The keys granted to `machine` for `user`: `{ secrets: [{ name, type, note, path }] }`, never a value. */
async function listFor(user, machine) {
  const answer = await ask(user, `/v1/machine/secrets?machineId=${encodeURIComponent(machine.id)}`);
  if (answer.status === 200 && !Array.isArray(answer.body.secrets)) {
    return unavailable;
  }
  return answer;
}

/**
 * The value of `name`, for `machine` and `user`: `{ name, type, path, value, lease }`, the value under a short lease the service made for it (it ends by itself: an older
 * client does not give it back). What a client that does not know the lease route reads.
 */
async function read(user, machine, name) {
  const answer = await ask(user, `/v1/secrets/${encodeURIComponent(name)}/read`, {
    method: 'POST',
    again: true,
    body: { machineId: machine.id, owner: String(user.email ?? '').toLowerCase() },
  });
  if (answer.status === 200 && typeof answer.body.value !== 'string') {
    return unavailable;
  }
  return answer;
}

/** A lease on `name` for `machine` and `user`, `{ ttlSec? }` long: `{ name, type, path, value, lease: { id, expiresAt } }`, for a client that gives the lease back when its command ended. */
async function lease(user, machine, name, fields) {
  const answer = await ask(user, `/v1/machine/secrets/${encodeURIComponent(name)}/lease`, {
    method: 'POST',
    again: true,
    body: { ...fields, machineId: machine.id, owner: String(user.email ?? '').toLowerCase() },
  });
  if (
    answer.status === 200 &&
    (typeof answer.body.value !== 'string' || typeof answer.body.lease?.id !== 'string')
  ) {
    return unavailable;
  }
  return answer;
}

/** Records the person's yes to `name` for one lease of `machine`: `{ approved: true }`. */
async function approve(user, machine, name) {
  return ask(user, `/v1/machine/secrets/${encodeURIComponent(name)}/approve`, {
    method: 'POST',
    body: { machineId: machine.id, owner: String(user.email ?? '').toLowerCase() },
  });
}

/** The machine gives lease `id` back: `{ released: true }`. */
async function release(user, machine, id) {
  return ask(user, `/v1/machine/leases/${encodeURIComponent(id)}/release`, {
    method: 'POST',
    body: { machineId: machine.id, owner: String(user.email ?? '').toLowerCase() },
  });
}

/**
 * Sets the value of `name` from `machine`: `{ value, note?, type?, path? }`. A new name is granted to this machine and owned by the person; the Settings
 * service refuses a person who does not hold `secrets.write`.
 */
async function put(user, machine, name, fields) {
  return ask(user, `/v1/secrets/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: { ...fields, machineId: machine.id },
  });
}

module.exports = { listFor, read, lease, approve, release, put };
