/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The Usage API: what was spent, in tokens and in US dollars, grouped by what it was for. It reads the
 * fork's own `transactions` ledger (every turn of every voice, every subagent, every coding-agent run, each row tagged
 * with its voice, project, provider and run, and the model calls of the host services) and nothing else.
 *
 *   POST /api/tenant/usage/jobs
 *
 * How a host service counts a model call it made itself: memory, the skills learner and project notes, web search and research
 * (`src/providers/job-ledger.mjs`). No session: the service presents a key the head already holds (`LEDGER_WRITERS`), which
 * says which one job it may write. The row is priced like a turn's and carries the person (absent where it is not known: the
 * installation's), the job as its `context`, the model, the provider and the account that paid. The answer is `{ costUsd }`,
 * that row at the same prices, for a job with a limit of money; `null` for a model neither the provider nor the table prices.
 *
 *   GET /api/tenant/usage?from=&to=&groupBy=person|voice|model|provider|project|conversation|job|day&scope=own|all
 *
 * `from` and `to` are ISO dates or datetimes; `from` is inclusive and a datetime `to` is exclusive, while a date-only `to`
 * names a whole day, which is included. They default to the last 30 days; `groupBy` defaults to `day`.
 *
 * Whose rows: the verified session's person, never a user id taken from a query. Everyone gets their own rows. An
 * administrator (`tenantAccess`: the owner, a member of the administrator role) may ask for `scope=all`, everyone's
 * rows; anyone else who sends it is not refused, they get their own rows, which is what the `scope` in the answer says.
 *
 *   GET /api/tenant/usage/windows?scope=own|all
 *
 * The limit windows of every provider as the host's budget guard last read them (`docs/develop/usage.md`): a plan's 5-hour and
 * weekly windows, a person's allowance, each as `usedFraction` and `resetsAt`, with the thresholds the guard alerts at. The guard
 * leaves them in the push directory this head mounts; nothing is read from a provider here. An administrator who sends `scope=all`
 * gets every reading; anyone else only the readings of their own plan and allowance (`userId` is theirs), never the shared omp
 * credential's or another person's.
 *
 *   GET /api/tenant/usage/conversation/:conversationId
 *
 * One conversation's cost for the signed-in person, over all time: the same aggregation as the `conversation`
 * grouping above (`aggregateUsage`, the same `shape()`), asked for that one conversation, so the composer's total and a row
 * of the Usage area cannot disagree. The group says how much of its `costUsd` the coding agents started from the conversation
 * spent (`agentCostUsd`, and `agentSubscriptionCostUsd` of that on a plan); the rest is the head's own turns. Before it adds up
 * it writes the ledger rows of this conversation's ended agents (the same writer the runs list uses), so an agent that just
 * ended is in the answer. An agent still running is not in the ledger: the client adds what its run reports so far.
 *
 * A group of a plan provider (`SUBSCRIPTION_PROVIDER_KINDS` of `data-schemas`) is a plan the person already pays for: its cost is what the same
 * tokens would have cost on an API key, and `subscription: true` tells the screen to say "would have cost" instead of
 * "spent". A group that mixes both carries `subscription: false` and the share in `subscriptionCostUsd`.
 *
 * A row written before the tags existed (no `providerKind`) is read at aggregation time as the provider that
 * `TENANT_MODEL_PROVIDERS` lists for its model, for the subscription flag and the `provider` grouping; a model no
 * provider lists stays unknown and billed. Nothing stored is rewritten. See `docs/develop/usage.md`.
 */
const fs = require('fs');
const path = require('path');
const { createHash, timingSafeEqual } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const { logger, USAGE_GROUP_BY, installationWork } = require('@librechat/data-schemas');
const {
  getBalanceConfig,
  modelProviderIndex,
  legacyChatProvider,
  getTransactionsConfig,
  customEndpointBilling,
  personLanguage,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { getAppConfig } = require('~/server/services/Config/app');
const { accessOf } = require('~/server/services/tenantAccess');
const { agentLabel, storedAgentId } = require('~/server/services/ownVoiceIds');
const db = require('~/models');

const router = express.Router();

const DEFAULT_PUSH_DIR = '/app/tenant-push';
const WINDOWS_FILE = 'usage-windows.json';
const DEFAULT_ALERTS = [0.8, 0.95];

const DAY_MS = 24 * 3600_000;
const DEFAULT_WINDOW_DAYS = 30;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
/** The shape of a conversation id the head sends: a UUID. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `from` of a conversation's whole history. */
const EPOCH = new Date(0);

/** The keys of the head's environment a host service writes rows with, and the job each writes. */
const LEDGER_WRITERS = [
  ['MEMORY_GATE_KEY', 'memory'],
  ['SKILLS_API_KEY', 'skills'],
  ['PROJECTS_API_KEY', 'skills'],
  ['WEBSEARCH_API_KEY', 'research'],
  /** A search one of Vera's rounds asked for. */
  ['WEBSEARCH_API_KEY', 'initiative'],
];
const MAX_TOKENS = 1e9;
/** One US dollar in the ledger's credits. */
const CREDITS_PER_USD = 1e6;

const digest = (value) => createHash('sha256').update(value).digest();

/** Whether the request presents a key that writes `job`'s rows. */
function writes(req, job) {
  const presented = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (presented == null) {
    return false;
  }
  const given = digest(presented);
  return LEDGER_WRITERS.some(
    ([name, written]) =>
      written === job && !!process.env[name] && timingSafeEqual(digest(process.env[name]), given),
  );
}

const isText = (value) => typeof value === 'string' && value !== '' && value.length <= 300;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKENS;

/** The row of a request's body, or null when a field is not of its shape. */
function jobRow(body) {
  const { job, userId, projectId, providerId, providerKind, model, accountId, usage } = body ?? {};
  const counts = [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite];
  const ok =
    [job, providerId, providerKind, model].every(isText) &&
    (userId === undefined || OBJECT_ID.test(userId)) &&
    (projectId === undefined || OBJECT_ID.test(projectId)) &&
    (accountId === undefined || isText(accountId)) &&
    counts.every(isCount);
  /** The person's own API key paid: the row is theirs, and nothing is taken from their allowance. */
  const own = body?.ownKey === true ? { ownKey: true } : {};
  return ok
    ? { job, userId, projectId, providerId, providerKind, model, accountId, usage, ...own }
    : null;
}

/** A date or datetime, or null when it is neither. A bare date is the start of that UTC day. */
function parseInstant(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const text = value.trim();
  const at = new Date(DATE_ONLY.test(text) ? `${text}T00:00:00.000Z` : text);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Whether `user` may ask for everyone's rows: an administrator. */
function seesEveryone(user) {
  return accessOf(user).kind === 'admin';
}

/**
 * `{ key -> label }` for the dimensions whose names are the installation's own: people and voices. An agent of a person's own
 * is named only to its person, whose documents alone are found (`agentLabel`).
 */
async function labelsOf(groupBy, keys, language) {
  const present = keys.filter((key) => key != null);
  if (present.length === 0) {
    return new Map();
  }
  try {
    if (groupBy === 'voice') {
      /* The names of what the report's rows are of, read after the report's own scope. */
      const agents = await installationWork('admin-usage', () =>
        mongoose.models.Agent?.find({ id: { $in: present.map(storedAgentId) } })
          .select('id name')
          .lean(),
      );
      const names = new Map((agents ?? []).map((agent) => [agent.id, agent.name]));
      return new Map(
        present.flatMap((key) => {
          const label = agentLabel(names, key, language);
          return label == null ? [] : [[key, label]];
        }),
      );
    }
    if (groupBy === 'person') {
      const users = await installationWork('admin-usage', () =>
        mongoose.models.User?.find({ _id: { $in: present } })
          .select('name username email')
          .lean(),
      );
      return new Map(
        (users ?? []).map((u) => [String(u._id), u.name || u.username || u.email || null]),
      );
    }
  } catch (error) {
    logger.warn('[tenant/usage] could not read the group labels', error);
  }
  return new Map();
}

const tokensOf = ({ input, output, cacheRead, cacheWrite }) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

function shape(sums) {
  const subscriptionCostUsd = sums.subscriptionCostUsd;
  return {
    tokens: tokensOf(sums),
    costUsd: sums.costUsd,
    subscriptionCostUsd,
    /** What people paid with API keys of their own: in `costUsd`, and no part of what the installation was billed. */
    ownKeyCostUsd: sums.ownKeyCostUsd,
    billableCostUsd:
      Math.round((sums.costUsd - subscriptionCostUsd - sums.ownKeyCostUsd) * 1e6) / 1e6,
    /** The part of `costUsd` coding agents spent, and the part of that which a plan covered. */
    agentCostUsd: sums.agentCostUsd,
    agentSubscriptionCostUsd: sums.agentSubscriptionCostUsd,
    subscription: sums.rows > 0 && sums.subscriptionRows === sums.rows,
    rows: sums.rows,
  };
}

/** What every read of the ledger passes besides its period: how rows written before the tags existed are read. */
const readOptions = () => ({
  /** Rows written before the tags existed name only their model: read their provider from the registry. */
  modelProviders: modelProviderIndex(),
  /** The one chat endpoint used to be `anthropic`: an untagged row of an unlisted model ran there. */
  legacyProvider: legacyChatProvider(),
});

/** A job row's cost in US dollars at the ledger's own prices (`createStructuredTransaction`), or null where they are a default guess. */
function costOf({ model, usage }, endpointTokenConfig) {
  if (!endpointTokenConfig?.[model] && !db.getValueKey(model)) {
    return null;
  }
  const inputTokenCount = usage.input + usage.cacheWrite + usage.cacheRead;
  const priced = { model, endpointTokenConfig, inputTokenCount };
  const input = db.getMultiplier({ ...priced, tokenType: 'prompt' });
  const output = db.getMultiplier({ ...priced, tokenType: 'completion' });
  const write = db.getCacheMultiplier({ ...priced, cacheType: 'write' }) ?? input;
  const read = db.getCacheMultiplier({ ...priced, cacheType: 'read' }) ?? input;
  const credits =
    usage.input * input + usage.cacheWrite * write + usage.cacheRead * read + usage.output * output;
  return Math.abs(credits) / CREDITS_PER_USD;
}

router.post('/jobs', async (req, res) => {
  const row = jobRow(req.body);
  if (!writes(req, row?.job ?? req.body?.job)) {
    return res.status(401).json({ code: 'unauthorized', reason: 'no key that writes this job' });
  }
  if (row == null) {
    return res.status(400).json({ code: 'invalid', reason: 'not a ledger row' });
  }
  const { job, userId, usage, ...tags } = row;
  try {
    const appConfig = await getAppConfig({ baseOnly: true });
    /** A model's price override, as a turn on the same endpoint bills it (a custom endpoint carries the provider's id). */
    const endpointTokenConfig = customEndpointBilling(tags.providerId, appConfig);
    await db.spendStructuredTokens(
      {
        user: userId,
        context: job,
        ...tags,
        endpointTokenConfig,
        /** A row with no person has no balance to take from. */
        balance: userId == null ? undefined : getBalanceConfig(appConfig),
        transactions: getTransactionsConfig(appConfig),
      },
      {
        promptTokens: { input: usage.input, write: usage.cacheWrite, read: usage.cacheRead },
        completionTokens: usage.output,
      },
    );
    return res.json({ costUsd: costOf({ model: tags.model, usage }, endpointTokenConfig) });
  } catch (error) {
    logger.error('[tenant/usage] could not write a job row', error);
    return res.status(500).json({ code: 'unavailable', reason: 'the ledger could not be written' });
  }
});

router.get('/', requireJwtAuth, async (req, res) => {
  const { groupBy = 'day', scope: requested = 'own' } = req.query;
  if (!USAGE_GROUP_BY.includes(groupBy)) {
    return res.status(400).json({
      code: 'invalid',
      reason: `groupBy must be one of ${USAGE_GROUP_BY.join(', ')}`,
    });
  }
  if (requested !== 'own' && requested !== 'all') {
    return res.status(400).json({ code: 'invalid', reason: 'scope must be own or all' });
  }

  const now = new Date();
  const toGiven = req.query.to != null && req.query.to !== '';
  const fromGiven = req.query.from != null && req.query.from !== '';
  let to = toGiven ? parseInstant(req.query.to) : now;
  if (to == null) {
    return res.status(400).json({ code: 'invalid', reason: 'to must be an ISO date or datetime' });
  }
  if (toGiven && DATE_ONLY.test(String(req.query.to).trim())) {
    to = new Date(to.getTime() + DAY_MS);
  }
  const from = fromGiven
    ? parseInstant(req.query.from)
    : new Date(to.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS);
  if (from == null) {
    return res
      .status(400)
      .json({ code: 'invalid', reason: 'from must be an ISO date or datetime' });
  }
  if (from >= to) {
    return res.status(400).json({ code: 'invalid', reason: 'from must be before to' });
  }

  const userId = String(req.user?.id ?? '');
  if (!OBJECT_ID.test(userId)) {
    return res.status(401).json({ code: 'unauthorized', reason: 'no signed-in person' });
  }
  /** The person's rows, whatever `scope` says, unless the person may see everyone's. */
  const everyone = seesEveryone(req.user) && requested === 'all';

  const read = async () => {
    const report = await db.aggregateUsage({
      from,
      to,
      groupBy,
      ...readOptions(),
      ...(everyone ? {} : { user: userId }),
    });
    const labels = await labelsOf(
      groupBy,
      report.groups.map((group) => group.key),
      personLanguage(req.headers),
    );
    return { report, labels };
  };

  try {
    const { report, labels } = everyone
      ? await installationWork('admin-usage', read)
      : await read();
    res.set('Cache-Control', 'no-store');
    return res.json({
      from: from.toISOString(),
      to: to.toISOString(),
      groupBy,
      scope: everyone ? 'all' : 'own',
      currency: 'USD',
      groups: report.groups.map((group) => ({
        key: group.key,
        ...(labels.has(group.key) && { label: labels.get(group.key) }),
        ...shape(group),
      })),
      totals: shape(report.totals),
    });
  } catch (error) {
    logger.error('[tenant/usage] could not read the ledger', error);
    return res.status(500).json({ code: 'unavailable', reason: 'the ledger could not be read' });
  }
});

/** The whole of a conversation's ledger rows as the person has them. */
router.get('/conversation/:conversationId', requireJwtAuth, async (req, res) => {
  const { conversationId } = req.params;
  if (!CONVERSATION_ID.test(conversationId)) {
    return res.status(400).json({ code: 'invalid', reason: 'malformed conversation id' });
  }
  const userId = String(req.user?.id ?? '');
  if (!OBJECT_ID.test(userId)) {
    return res.status(401).json({ code: 'unauthorized', reason: 'no signed-in person' });
  }

  try {
    const report = await db.aggregateUsage({
      from: EPOCH,
      to: new Date(Date.now() + DAY_MS),
      groupBy: 'conversation',
      conversationId,
      user: userId,
      ...readOptions(),
    });
    const group = report.groups.find((one) => one.key === conversationId);
    res.set('Cache-Control', 'no-store');
    return res.json({
      conversationId,
      currency: 'USD',
      ...shape(group ?? report.totals),
    });
  } catch (error) {
    logger.error('[tenant/usage] could not read the conversation ledger', error);
    return res.status(500).json({ code: 'unavailable', reason: 'the ledger could not be read' });
  }
});

/** What the guard last left: `{ at, alerts, readings }`, or the empty answer when it has not run (or its file cannot be read). */
function readWindows() {
  try {
    const kept = JSON.parse(
      fs.readFileSync(
        path.join(process.env.TENANT_PUSH_DIR ?? DEFAULT_PUSH_DIR, WINDOWS_FILE),
        'utf8',
      ),
    );
    return {
      at: typeof kept.at === 'string' ? kept.at : null,
      alerts: Array.isArray(kept.alerts) && kept.alerts.length > 0 ? kept.alerts : DEFAULT_ALERTS,
      readings: Array.isArray(kept.readings) ? kept.readings : [],
    };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.warn('[tenant/usage] could not read the guard windows', error);
    }
    return { at: null, alerts: DEFAULT_ALERTS, readings: [] };
  }
}

router.get('/windows', requireJwtAuth, (req, res) => {
  const { scope: requested = 'own' } = req.query;
  if (requested !== 'own' && requested !== 'all') {
    return res.status(400).json({ code: 'invalid', reason: 'scope must be own or all' });
  }
  const userId = String(req.user?.id ?? '');
  if (!OBJECT_ID.test(userId)) {
    return res.status(401).json({ code: 'unauthorized', reason: 'no signed-in person' });
  }
  const everyone = seesEveryone(req.user) && requested === 'all';
  const kept = readWindows();
  res.set('Cache-Control', 'no-store');
  return res.json({
    ...kept,
    scope: everyone ? 'all' : 'own',
    readings: everyone
      ? kept.readings
      : kept.readings.filter((reading) => reading.userId === userId),
  });
});

module.exports = router;
