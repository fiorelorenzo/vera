/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The PostgreSQL wizard's check before the connector is saved (LOR-834): `POST /api/tenant/connectors/postgres/test`, body
 * `{ connection, readOnly? }` where `connection` is the base64 JSON document the wizard would save as the connector's credential
 * (`deploy/overlay/mcp/postgres-connection.mjs`). The database server only exists in this container's image, so this is where the proof runs:
 * the same launcher the saved connector starts is started with that connection, asked for its tools and for one `search_objects` call (a
 * read), and stopped (`services/tenantDatabaseProbe.js`).
 *
 * Who may: the signed-in person, and only one who may add a catalog connector. That is the Settings service's to say, not this process's: the
 * route asks the service for the catalog with the person's signed identity (`GET /v1/connectors/catalog`, which needs `connectors.add_supported`)
 * and goes on only when it answers 200; its 403 is answered as 403. Without `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` it is the
 * app's 404. A person has one test running at a time (a second is a 429), and nothing of the connection is logged or answered.
 *
 * Answer: `{ ok, tools?, call?: { ok, count? }, code?, reason? }`; `code` is one of `not_connection`, `auth`, `host_not_found`, `unreachable`,
 * `tls`, `ssh`, `database_missing`, `not_available`, `call_failed`, `timeout`, `failed`, and `reason` its sentence in English, which the client
 * replaces by wording the code.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { createDatabaseProbe } = require('~/server/services/tenantDatabaseProbe');

const router = express.Router();

const AUDIENCE = 'settings';
const AUTHORIZE_TIMEOUT_MS = 10_000;
/** A connection is a few hundred bytes; a private key of an SSH tunnel is the biggest part of it. */
const MAX_CONNECTION = 24 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** What runs the probe: a test replaces it with its own process through `router.probe`. */
router.probe = createDatabaseProbe();

const running = new Set();

const fail = (res, status, code, message) => res.status(status).json({ ok: false, code, message });

/** Read per request: the deployment's env, and a test flips it. */
function upstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/**
 * Whether the Settings service lets this person add a connector from the catalog.
 * @returns {Promise<{ allowed: true } | { allowed: false, status: number, body: object }>}
 */
async function mayAdd(req, target) {
  try {
    const response = await fetch(`${target.base}/v1/connectors/catalog`, {
      headers: {
        authorization: `Bearer ${target.key}`,
        ...identityHeaders(req.user, { aud: AUDIENCE }),
      },
      signal: AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS),
    });
    if (response.ok) {
      return { allowed: true };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        allowed: false,
        status: 403,
        body: {
          ok: false,
          code: 'forbidden',
          message: 'you may not add a connector from the catalog',
        },
      };
    }
    logger.warn(`[tenant/connectors/postgres] the Settings service answered ${response.status}`);
    return {
      allowed: false,
      status: 502,
      body: { ok: false, code: 'unavailable', message: 'the Settings service could not be asked' },
    };
  } catch (error) {
    logger.warn(
      `[tenant/connectors/postgres] the Settings service is unreachable: ${error?.name ?? 'Error'}`,
    );
    return {
      allowed: false,
      status: 502,
      body: { ok: false, code: 'unavailable', message: 'the Settings service could not be asked' },
    };
  }
}

router.post('/test', requireJwtAuth, express.json({ limit: '48kb' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const target = upstream();
  if (target == null) {
    return res.status(404).json({ message: 'Not found' });
  }
  const user = req.user;
  if (!user?.id) {
    return fail(res, 401, 'unauthorized', 'User not authenticated');
  }
  const { connection, readOnly } = req.body ?? {};
  if (
    typeof connection !== 'string' ||
    connection === '' ||
    connection.length > MAX_CONNECTION ||
    !BASE64.test(connection)
  ) {
    return fail(res, 400, 'bad_request', 'send the connection as base64 text');
  }
  if (readOnly !== undefined && typeof readOnly !== 'boolean') {
    return fail(res, 400, 'bad_request', 'readOnly is true or false');
  }
  const allowed = await mayAdd(req, target);
  if (!allowed.allowed) {
    return res.status(allowed.status).json(allowed.body);
  }
  const who = String(user.id);
  if (running.has(who)) {
    return fail(res, 429, 'busy', 'a check of yours is still running');
  }
  running.add(who);
  try {
    const answer = await router.probe({ connection, readOnly: readOnly === true });
    return res.json(answer);
  } catch (error) {
    logger.warn(`[tenant/connectors/postgres] the probe failed: ${error?.name ?? 'Error'}`);
    return res.json({ ok: false, code: 'failed', reason: 'The connection could not be opened.' });
  } finally {
    running.delete(who);
  }
});

module.exports = router;
