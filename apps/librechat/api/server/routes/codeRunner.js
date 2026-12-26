/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "Runners".
 *
 * What a paired machine's runner asks of Vera Code's service, carried with the head's key. The machine's key has been checked by the relay
 * (`machinesRemote.js`); which machine asks and whose it is are written here over whatever its body says, so a key acts as its person only.
 */
const { logger } = require('@librechat/data-schemas');

const OPS = new Set([
  'check',
  'poll',
  'job',
  'heartbeat',
  'token',
  'configured',
  'heard',
  'await',
  'give-back',
  'failed',
  'tool',
  'stop',
  'forget',
]);
/** A request for work is held open by the service; this waits a little longer than it does. */
const TIMEOUT_MS = 40_000;

const config = () => ({
  url: (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, ''),
  key: (process.env.CODE_SERVICE_KEY ?? '').trim(),
});

const runnerOf = (user, machine) => ({
  runner: `${user.id}/${machine.id}`,
  person: user.email,
  name: machine.name,
});

function ask(op, body, signal) {
  const { url, key } = config();
  return fetch(`${url}/runner/${op}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
      : AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** `POST /code/<op>` of a machine whose runner is switched on. */
async function relayRunner(req, res, { machine, user }) {
  const { url, key } = config();
  const { op } = req.params;
  if (url === '' || key === '' || !OPS.has(op)) {
    return res
      .status(404)
      .json({ code: url === '' || key === '' ? 'CODE_NOT_CONFIGURED' : 'NOT_FOUND' });
  }
  /** A runner that hangs up is given no card: the service is told by hanging up on it. */
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  try {
    const answer = await ask(op, { ...req.body, ...runnerOf(user, machine) }, gone.signal);
    return res.status(answer.status).json(await answer.json());
  } catch (error) {
    if (gone.signal.aborted) {
      return undefined;
    }
    logger.error(`[machines] the code service could not be asked: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
}

/** Takes back what a removed or switched off machine held. Best effort: a claim it leaves behind lapses on its own. */
async function forgetRunner(user, machineId) {
  const { url, key } = config();
  if (url === '' || key === '') {
    return;
  }
  const owner = { id: String(user.id ?? user._id), email: user.email };
  await ask('forget', runnerOf(owner, { id: machineId })).catch((error) =>
    logger.warn(`[machines] the code service was not told a runner is gone: ${error.message}`),
  );
}

module.exports = { relayRunner, forgetRunner };
