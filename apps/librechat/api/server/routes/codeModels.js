/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/code.md, "Model calls".
 *
 * The models of a Vera Code run: `POST /anthropic/v1/messages` and `POST /openai/v1/responses` under the machine relay. The caller is a
 * run, not a machine: its only credential is the run token the code service gave with the claim, sent where a provider key would go. Every
 * call asks the code service whose run it is, so a token stops working with its claim. The person's grants and the project's account
 * apply; a plan is spent through the subscription proxy under the person's account prefixes, an API-key provider with the head's own key.
 * A usage limit is answered with its reset time, and the code service parks the run until then.
 */
const express = require('express');
const { Readable } = require('node:stream');
const { logger } = require('@librechat/data-schemas');
const { getProviderConfig, subscriptionFetch } = require('@librechat/api');
const { Machine, User } = require('~/db/models');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { getAppConfig } = require('~/server/services/Config/app');
const { mayPick, resolveRef } = require('~/server/services/tenantModel');
const db = require('~/models');

const TOKEN = /^vr_[a-f0-9]{64}$/;
const BODY_LIMIT = '32mb';
const CODE_TIMEOUT_MS = 5000;
/** A limit that resets this soon is the client's own retry; a later one parks the run. */
const PARK_AFTER_MS = 2 * 60 * 1000;
/** For a limit that says nothing about its reset. */
const UNKNOWN_RESET_MS = 15 * 60 * 1000;
const PASSED_HEADERS = [
  'accept',
  'anthropic-version',
  'anthropic-beta',
  'openai-beta',
  'user-agent',
];
const ANSWERED_HEADERS = ['content-type', 'retry-after', 'request-id'];

const send = (res, status, code, extra) => res.status(status).json({ code, ...extra });

const codeUrl = () => (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, '');

async function askCode(path, body) {
  return fetch(`${codeUrl()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CODE_TIMEOUT_MS),
  });
}

/** The run a request's token is of, with its person, answering the refusal itself. */
async function authenticate(req, res, next) {
  if (codeUrl() === '') {
    return send(res, 404, 'NOT_FOUND');
  }
  const token =
    req.headers['x-api-key'] ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (typeof token !== 'string' || !TOKEN.test(token)) {
    return send(res, 401, 'RUN_TOKEN_INVALID');
  }
  try {
    const answer = await askCode('/run-token', { token });
    if (answer.status === 401) {
      return send(res, 401, 'RUN_TOKEN_INVALID');
    }
    if (!answer.ok) {
      return send(res, 502, 'CODE_UNAVAILABLE');
    }
    const run = await answer.json();
    const person = run.person
      ? await User.findOne({ email: run.person.toLowerCase() })
          .select('email role accessEndedAt guestExpiresAt')
          .lean()
      : null;
    if (!person || isAccessEnded(person)) {
      return send(res, 403, 'PERSON_NOT_ALLOWED');
    }
    const user = { id: String(person._id), email: person.email, role: person.role };
    if (!(await Machine.exists({ user: user.id, id: run.machine, revokedAt: null }))) {
      return send(res, 403, 'MACHINE_NOT_ALLOWED');
    }
    req.run = { token, user, pays: run.pays };
    return next();
  } catch (error) {
    logger.error(`[codeModels] the run could not be checked: ${error.message}`);
    return send(res, 502, 'CODE_UNAVAILABLE');
  }
}

/** The provider model of `model` this protocol speaks to, among the project's when it names who pays. */
function targetOf(protocol, model, pays) {
  let providers;
  try {
    providers = JSON.parse(process.env.TENANT_MODEL_PROVIDERS ?? '{}');
  } catch {
    return null;
  }
  for (const [endpoint, models] of Object.entries(providers)) {
    const owner = Object.hasOwn(models, model) ? models[model] : undefined;
    const speaks =
      protocol === 'anthropic'
        ? endpoint === 'anthropic'
        : !['anthropic', 'google', 'bedrock'].includes(endpoint);
    if (owner && speaks && (!pays || owner.providerId === pays.provider)) {
      return resolveRef(`${owner.providerId}/${model}`);
    }
  }
  return null;
}

/** Where a call goes and with what key: the subscription proxy under the person's account, or the provider with the installation's key. */
async function upstreamOf(protocol, target, user, account) {
  const path = protocol === 'anthropic' ? '/v1/messages' : '/responses';
  if (target.providerKind === 'subscription') {
    const base = (process.env.TENANT_SUBSCRIPTION_PROXY_URL ?? '').replace(/\/+$/, '');
    return {
      url: `${base}${protocol === 'anthropic' ? path : `/v1${path}`}`,
      key: process.env.SUBSCRIPTION_PROXY_API_KEY,
      send: subscriptionFetch({
        endpoint: target.endpoint,
        user: { ...user, ...(account ? { subscriptionAccount: account } : {}) },
      }),
    };
  }
  const appConfig = await getAppConfig({ baseOnly: true });
  const req = { user, config: appConfig, body: {}, headers: {}, query: {}, params: {} };
  const options = await getProviderConfig({ provider: target.endpoint, appConfig }).getOptions({
    req,
    endpoint: target.endpoint,
    model_parameters: { model: target.modelId },
    db: { getUserKey: db.getUserKey, getUserKeyValues: db.getUserKeyValues },
  });
  const config = options.llmConfig ?? {};
  const base =
    protocol === 'anthropic'
      ? (config.anthropicApiUrl ?? config.clientOptions?.baseURL ?? 'https://api.anthropic.com')
      : (options.configOptions?.baseURL ?? 'https://api.openai.com/v1');
  return {
    url: `${base.replace(/\/+$/, '')}${path}`,
    key: config.apiKey ?? config.openAIApiKey,
    send: fetch,
  };
}

/** When a refused call may be made again, in milliseconds since the epoch, from whatever the provider says. */
function resetOf(headers, text, now = Date.now()) {
  const after = Number(headers.get('retry-after'));
  if (after > 0) {
    return now + after * 1000;
  }
  const unified = Number(headers.get('anthropic-ratelimit-unified-reset'));
  if (unified > 0) {
    return unified * 1000;
  }
  try {
    const { error } = JSON.parse(text);
    if (error?.resets_at > 0) {
      return error.resets_at * 1000;
    }
    if (error?.resets_in_seconds > 0) {
      return now + error.resets_in_seconds * 1000;
    }
  } catch {
    // not JSON: nothing said
  }
  return now + UNKNOWN_RESET_MS;
}

async function limited(req, res, response) {
  const resetAt = resetOf(response.headers, await response.text());
  const wait = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  if (resetAt - Date.now() >= PARK_AFTER_MS) {
    await askCode('/run-token/limit', { token: req.run.token, resetAt }).catch((error) =>
      logger.error(`[codeModels] the run could not be parked: ${error.message}`),
    );
  }
  res.set('retry-after', String(wait));
  return res.status(429).json({
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: `A usage limit was reached; it resets at ${new Date(resetAt).toISOString()}.`,
      resets_at: Math.ceil(resetAt / 1000),
    },
  });
}

const relay = (protocol) => async (req, res) => {
  const { user, pays } = req.run;
  const model = req.body?.model;
  const target = typeof model === 'string' ? targetOf(protocol, model, pays) : null;
  const account = pays?.account;
  if (!target || !(await mayPick(user, account ? `${target.ref}#${account}` : target.ref))) {
    return send(res, 403, 'MODEL_NOT_ALLOWED');
  }
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  try {
    const upstream = await upstreamOf(protocol, target, user, account);
    const headers = Object.fromEntries(
      PASSED_HEADERS.filter((name) => req.headers[name]).map((name) => [name, req.headers[name]]),
    );
    headers['content-type'] = 'application/json';
    if (protocol === 'anthropic') {
      headers['x-api-key'] = upstream.key;
    } else {
      headers.authorization = `Bearer ${upstream.key}`;
    }
    const response = await upstream.send(upstream.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(req.body),
      signal: gone.signal,
    });
    if (response.status === 429) {
      return limited(req, res, response);
    }
    res.status(response.status);
    for (const name of ANSWERED_HEADERS) {
      const value = response.headers.get(name);
      if (value) {
        res.set(name, value);
      }
    }
    if (!response.body) {
      return res.end();
    }
    return Readable.fromWeb(response.body)
      .on('error', () => res.destroy())
      .pipe(res);
  } catch (error) {
    if (gone.signal.aborted) {
      return undefined;
    }
    logger.error(`[codeModels] the model could not be reached: ${error.message}`);
    return send(res, 502, 'MODEL_UNAVAILABLE');
  }
};

const router = express.Router();
/** The token is checked before a body is read, so a refused call's body is never parsed. */
const body = express.json({ limit: BODY_LIMIT });
router.post('/anthropic/v1/messages', authenticate, body, relay('anthropic'));
router.post('/openai/v1/responses', authenticate, body, relay('openai'));
router.use((_req, res) => send(res, 404, 'NOT_FOUND'));

module.exports = router;
