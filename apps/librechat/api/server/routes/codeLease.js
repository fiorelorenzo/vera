/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "What a run is given".
 *
 * The one key a Vera Code run leases, to push its branch: what `vera-lease` asks of its channel (`GET /secrets`, `POST /leases`, its value and
 * its release) under `/api/machines/remote/run`. The caller is a run: its credential is the run token of its claim, on a machine whose runner
 * is still switched on. The code service holds the key and says whether the token may have it.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { authenticateRun } = require('./codeModels');

const TIMEOUT_MS = 10_000;

const authenticate = authenticateRun((machine) => (machine.doors?.code === true ? null : 'code'));

async function relay(req, res) {
  const url = (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, '');
  try {
    const answer = await fetch(`${url}/run-lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: req.run.token,
        method: req.method,
        path: req.path,
        secret: req.body?.secret,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.status(answer.status).json(await answer.json());
  } catch (error) {
    logger.error(`[codeLease] the code service could not be asked: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
}

const router = express.Router();
router.use(authenticate, express.json({ limit: '4kb' }), relay);

module.exports = router;
