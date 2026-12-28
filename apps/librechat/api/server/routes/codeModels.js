/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "Model calls".
 *
 * The models of a Vera Code run: `POST /anthropic/v1/messages` and `POST /openai/v1/responses` under the machine relay. The caller is a
 * run, not a machine: its only credential is the run token the code service gave with the claim, sent where a provider key would go. Every
 * call asks the code service whose run it is and is counted there, and a stream still open is asked about again, so a token stops working
 * with its claim. The person's grants apply; a project that names who pays spends that provider and that account and nothing else. A plan
 * is spent through the subscription proxy under the person's account prefixes, an API-key provider with the head's own key. Every call is
 * logged and written in the spend ledger. A usage limit is answered with its reset time, and the code service parks the run until then.
 */
const express = require('express');
const { Readable } = require('node:stream');
const { logger, installationWork } = require('@librechat/data-schemas');
const {
  accountPrefixes,
  getProviderConfig,
  subscriptionFetch,
  getBalanceConfig,
  getTransactionsConfig,
  ledgerTags,
  ownKeyFor,
  ownKeyRecordOf,
} = require('@librechat/api');
const { Machine, User } = require('~/db/models');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { getAppConfig } = require('~/server/services/Config/app');
const { mayPick, resolveRef, speaksAnthropic } = require('~/server/services/tenantModel');
const { usageReader } = require('~/server/services/codeUsage');
const machines = require('~/server/services/machines');
const db = require('~/models');

const TOKEN = /^vr_[a-f0-9]{64}$/;
const BODY_LIMIT = '32mb';
const CODE_TIMEOUT_MS = 5000;
/** A limit that resets this soon is the client's own retry; a later one parks the run. */
const PARK_AFTER_MS = 2 * 60 * 1000;
/** How long a client is told to wait after a limit that says nothing about its reset. */
const UNKNOWN_RESET_MS = 60 * 1000;
/** The longest reset that is believed: the longest limit window there is. */
const MAX_RESET_MS = 7 * 24 * 3600 * 1000;
/** The calls one run may have open at once: its main turn, its subagents and its side models. */
const MAX_OPEN_CALLS = 8;
/** How often an open stream asks whether its claim still lasts. */
const options = { recheckMs: 5000 };
/** The fields of a request that are passed on: what omp sends. Nothing that reaches a provider's own tools, stored state or files. */
const BODY_FIELDS = {
  anthropic: [
    'model',
    'messages',
    'system',
    'max_tokens',
    'stream',
    'tools',
    'tool_choice',
    'thinking',
    'output_config',
    'context_management',
    'temperature',
    'top_p',
    'top_k',
    'stop_sequences',
    'metadata',
  ],
  openai: [
    'model',
    'input',
    'instructions',
    'max_output_tokens',
    'stream',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'reasoning',
    'include',
    'text',
    'temperature',
    'top_p',
    'truncation',
    'prompt_cache_key',
    'prompt_cache_retention',
  ],
};
/** A tool the run executes itself; every other type runs at the provider. */
const OWN_TOOL = new Set([undefined, 'custom', 'function']);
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

/** The run's machine while it is still paired to the person, with the services switched off for it. */
const machineOf = (user, id) =>
  Machine.findOne({ user: user.id, id, revokedAt: null }).select('doors').lean();

/**
 * The run a request's token is of, with its person, answering the refusal itself. `refusal` says what of the machine's profile the route needs:
 * the service it names when the machine lacks it, null when it may pass.
 */
const authenticateRun = (refusal) => async (req, res, next) => {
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
    /* TENANT-ONLY: the run's token says whose it is: who is asking, before there is a person. */
    const person = run.person
      ? await installationWork('sign-in', () =>
          User.findOne({ email: run.person.toLowerCase() })
            .select('email role accessEndedAt guestExpiresAt')
            .lean(),
        )
      : null;
    if (!person || isAccessEnded(person)) {
      return send(res, 403, 'PERSON_NOT_ALLOWED');
    }
    const user = { id: String(person._id), email: person.email, role: person.role };
    const machine = await machineOf(user, run.machine);
    if (!machine) {
      return send(res, 403, 'MACHINE_NOT_ALLOWED');
    }
    const needs = refusal(machine);
    if (needs) {
      return send(res, 403, 'NOT_RECEIVED', { needs });
    }
    const hidden = machines.hiddenSection(user, 'connectors');
    if (hidden) {
      return send(res, 403, 'SECTION_NOT_GRANTED', { section: hidden });
    }
    req.run = { ...run, token, user };
    return next();
  } catch (error) {
    logger.error(`[codeModels] the run could not be checked: ${error.message}`);
    return send(res, 502, 'CODE_UNAVAILABLE');
  }
};

/** The provider model of `model` this protocol speaks to, among the project's when it names who pays. */
function targetOf(protocol, model, pays) {
  let providers;
  try {
    providers = JSON.parse(process.env.TENANT_MODEL_PROVIDERS ?? '{}');
  } catch {
    return null;
  }
  for (const models of Object.values(providers)) {
    const owner = Object.hasOwn(models, model) ? models[model] : undefined;
    if (!owner || (pays && owner.providerId !== pays.provider)) {
      continue;
    }
    /** A Claude plan is filed under its provider's own id, so the protocol is read off the target, never off the endpoint's name. */
    const target = resolveRef(`${owner.providerId}/${model}`);
    const speaks =
      target != null &&
      (protocol === 'anthropic'
        ? speaksAnthropic(target)
        : !speaksAnthropic(target) && !['google', 'bedrock'].includes(target.endpoint));
    if (speaks) {
      return target;
    }
  }
  return null;
}

/** Where a call goes and with what key: the subscription proxy under the person's account, or the provider with the installation's key. */
async function upstreamOf(protocol, target, user, account) {
  const path = protocol === 'anthropic' ? '/v1/messages' : '/responses';
  if (target.providerKind === 'subscription') {
    /** TENANT-ONLY: a plan takes no key of a person's own, so a person account is refused. */
    await ownKeyFor({ user, endpoint: target.endpoint, keyless: true });
    const base = (process.env.TENANT_SUBSCRIPTION_PROXY_URL ?? '').replace(/\/+$/, '');
    const spent = { account: null };
    return {
      url: `${base}${protocol === 'anthropic' ? path : `/v1${path}`}`,
      key: process.env.SUBSCRIPTION_PROXY_API_KEY,
      spent,
      send: subscriptionFetch({
        endpoint: target.endpoint,
        user: { ...user, ...(account ? { subscriptionAccount: account } : {}) },
        /** The project's account is the only one: its limit is the run's limit, and no other account of the person is touched. */
        ...(account ? { routes: (who) => accountPrefixes({ ...who, only: true }) } : {}),
        baseFetch: (url, init) => {
          spent.account = String(JSON.parse(init.body).model).split('/')[0].slice(0, 9);
          return fetch(url, init);
        },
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
    spent: { account: `api-key:${target.providerId}` },
    send: fetch,
  };
}

/** When a refused call may be made again, in milliseconds since the epoch, from whatever the provider says; null when it says nothing. */
function resetOf(headers, text, now = Date.now()) {
  const after = Number(headers.get('retry-after'));
  const unified = Number(headers.get('anthropic-ratelimit-unified-reset'));
  if (after > 0) {
    return now + after * 1000;
  }
  if (unified > 0) {
    return unified * 1000;
  }
  try {
    const { error } = JSON.parse(text);
    if (error?.resets_at > 0) {
      return error.resets_at * 1000;
    }
    return error?.resets_in_seconds > 0 ? now + error.resets_in_seconds * 1000 : null;
  } catch {
    return null;
  }
}

function tooMany(res, resetAt, message) {
  res.set('retry-after', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
  return res.status(429).json({
    type: 'error',
    error: { type: 'rate_limit_error', message, resets_at: Math.ceil(resetAt / 1000) },
  });
}

async function limited(req, res, response, model) {
  const said = resetOf(response.headers, await response.text());
  const resetAt = Math.min(said ?? Date.now() + UNKNOWN_RESET_MS, Date.now() + MAX_RESET_MS);
  if (said != null && resetAt - Date.now() >= PARK_AFTER_MS) {
    await askCode('/run-token/limit', { token: req.run.token, model, resetAt }).catch((error) =>
      logger.error(`[codeModels] the run could not be parked: ${error.message}`),
    );
  }
  return tooMany(
    res,
    resetAt,
    `A usage limit was reached; it resets at ${new Date(resetAt).toISOString()}.`,
  );
}

/**
 * Whether a content block, or one inside it (a message's content, a tool's result), points at something the provider keeps: a file source,
 * an OpenAI `file_id`, or a reference to a stored item. A tool call's arguments are the run's own data and are never looked into.
 */
function pointsAtStored(blocks) {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (block) =>
        block?.type === 'item_reference' ||
        block?.source?.type === 'file' ||
        (['input_file', 'input_image'].includes(block?.type) && block.file_id != null) ||
        (block?.id != null && Object.keys(block).length === 1) ||
        pointsAtStored(block?.content) ||
        pointsAtStored(block?.output),
    )
  );
}

/** The request as it is passed on: the fields omp sends, and no tool that would run at the provider. Null when it points at stored files. */
function forwarded(protocol, body) {
  const kept = Object.fromEntries(
    BODY_FIELDS[protocol]
      .filter((name) => body[name] !== undefined)
      .map((name) => [name, body[name]]),
  );
  if (Array.isArray(kept.tools)) {
    kept.tools = kept.tools.filter((tool) => OWN_TOOL.has(tool?.type));
  }
  if (protocol === 'openai') {
    kept.store = false;
  }
  return [kept.messages, kept.system, kept.input].some(pointsAtStored) ? null : kept;
}

/** Writes what a call used in the spend ledger, like any turn of the person. */
async function meter(user, target, appConfig, { input, write, read, output }) {
  if (!input && !write && !read && !output) {
    return;
  }
  await db.spendStructuredTokens(
    {
      user: user.id,
      model: target.modelId,
      context: 'code',
      balance: getBalanceConfig(appConfig),
      transactions: getTransactionsConfig(appConfig),
      ...ledgerTags(
        { endpoint: target.endpoint, ownKeyProviders: ownKeyRecordOf(user) },
        target.modelId,
      ),
    },
    { promptTokens: { input, write, read }, completionTokens: output },
  );
}

/** Whether the installation's per-person allowance leaves this person nothing to spend. */
async function allowanceSpent(user, appConfig) {
  if (!getBalanceConfig(appConfig)?.enabled) {
    return false;
  }
  const balance = await db.findBalanceByUser(user.id);
  return balance != null && balance.tokenCredits <= 0;
}

/** Calls open now, by run. */
const open = new Map();

const relay = (protocol) => async (req, res) => {
  const { key: run, token, user, pays, project } = req.run;
  const model = req.body?.model;
  const target = typeof model === 'string' ? targetOf(protocol, model, pays) : null;
  const account = pays?.account;
  const body = target ? forwarded(protocol, req.body) : null;
  /** In the message itself: the head's console format prints nothing else of a record. */
  const log = (outcome, spent) =>
    logger.info(
      `[codeModels] call run=${run} person=${user.email} project=${project} model=${JSON.stringify(target?.ref ?? String(model).slice(0, 100))} account=${spent ?? '-'} outcome=${outcome}`,
    );
  const refuse = (status, code) => {
    log(code);
    return send(res, status, code);
  };
  if (!target || !(await mayPick(user, account ? `${target.ref}#${account}` : target.ref))) {
    return refuse(403, 'MODEL_NOT_ALLOWED');
  }
  if (!body) {
    return refuse(400, 'STORED_CONTENT_NOT_ALLOWED');
  }
  if ((open.get(run) ?? 0) >= MAX_OPEN_CALLS) {
    log('TOO_MANY_OPEN_CALLS');
    return tooMany(
      res,
      Date.now() + options.recheckMs,
      'This run has too many calls open at once.',
    );
  }
  /** The client may have left while the person's grants were asked: `close` has fired already, and nothing may be held for it. */
  if (res.destroyed) {
    return log('cut');
  }
  open.set(run, (open.get(run) ?? 0) + 1);
  const gone = new AbortController();
  /** A stream outlives no claim and no switch: both are asked about again while it runs. */
  const watch = setInterval(async () => {
    const [still, machine] = await Promise.all([
      askCode('/run-token', { token }).catch(() => null),
      machineOf(user, req.run.machine).catch(() => undefined),
    ]);
    if (still?.status === 401 || machine === null || machine?.doors?.models === false) {
      gone.abort();
      res.destroy();
    }
  }, options.recheckMs);
  let reader = null;
  /** The input's size in tokens, for an answer cut before it said what it used. */
  let estimate = 0;
  let appConfig;
  let done = false;
  const finish = (outcome, spent) => {
    if (done) {
      return;
    }
    done = true;
    clearInterval(watch);
    open.set(run, open.get(run) - 1);
    if (open.get(run) <= 0) {
      open.delete(run);
    }
    log(outcome, spent);
    if (reader) {
      meter(user, target, appConfig, reader.usage(estimate)).catch((error) =>
        logger.error(`[codeModels] a call could not be metered: ${error.message}`),
      );
    }
  };
  let spentOn = null;
  res.on('close', () => {
    const cut = !res.writableFinished;
    gone.abort();
    finish(cut ? 'cut' : String(res.statusCode), spentOn);
  });
  try {
    appConfig = await getAppConfig({ baseOnly: true });
    /** The allowance is the installation's: a call the person's own key pays is not stopped by it. */
    if (
      (await allowanceSpent(user, appConfig)) &&
      (target.providerKind === 'subscription' ||
        !(await ownKeyFor({ user, endpoint: target.endpoint, model: target.modelId })))
    ) {
      return send(res, 402, 'ALLOWANCE_SPENT');
    }
    const counted = await askCode('/run-token', { token, model: target.modelId });
    if (counted.status === 429) {
      return tooMany(
        res,
        Date.now() + UNKNOWN_RESET_MS,
        'This run has made all the model calls it may.',
      );
    }
    if (!counted.ok) {
      return send(res, 401, 'RUN_TOKEN_INVALID');
    }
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
    let sent;
    const response = await upstream.send(upstream.url, {
      method: 'POST',
      headers,
      body: (sent = JSON.stringify(body)),
      signal: gone.signal,
    });
    spentOn = upstream.spent.account;
    if (response.status === 429) {
      return limited(req, res, response, target.modelId);
    }
    /** A refusal of the person's own key may repeat part of it: the provider's words stop here. */
    if (!response.ok && ownKeyRecordOf(user).includes(target.providerId)) {
      await response.body?.cancel();
      return send(res, response.status, 'OWN_KEY_REFUSED');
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
    if (response.ok) {
      estimate = Math.ceil(sent.length / 4);
      reader = usageReader(response.headers.get('content-type')?.includes('event-stream'));
    }
    const answer = Readable.fromWeb(response.body);
    answer.on('data', (chunk) => reader?.write(chunk));
    answer.on('error', () => res.destroy());
    return answer.pipe(res);
  } catch (error) {
    if (gone.signal.aborted) {
      return undefined;
    }
    logger.error(`[codeModels] the model could not be reached: ${error.message}`);
    return send(res, 502, 'MODEL_UNAVAILABLE');
  }
};

const authenticate = authenticateRun((machine) =>
  machine.doors?.models === false ? 'models' : null,
);

const router = express.Router();
/** The token is checked before a body is read, so a refused call's body is never parsed. */
const parse = express.json({ limit: BODY_LIMIT });
router.post('/anthropic/v1/messages', authenticate, parse, relay('anthropic'));
router.post('/openai/v1/responses', authenticate, parse, relay('openai'));
router.use((_req, res) => send(res, 404, 'NOT_FOUND'));

module.exports = router;
module.exports.options = options;
module.exports.authenticateRun = authenticateRun;
