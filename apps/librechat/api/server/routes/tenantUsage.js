/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The Usage API (LOR-705): what was spent, in tokens and in US dollars, grouped by what it was for. It reads the
 * fork's own `transactions` ledger (every turn of every voice, every subagent, every coding-agent run, each row tagged
 * with its voice, project, provider and run, LOR-704) and nothing else.
 *
 *   GET /api/tenant/usage?from=&to=&groupBy=person|voice|model|provider|project|conversation|day&scope=own|all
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
 * The limit windows of every provider as the host's budget guard last read them (LOR-706, `docs/usage.md`): a plan's 5-hour and
 * weekly windows, a person's allowance, each as `usedFraction` and `resetsAt`, with the thresholds the guard alerts at. The guard
 * leaves them in the push directory this head mounts; nothing is read from a provider here. An administrator who sends `scope=all`
 * gets every reading; anyone else only the readings of their own plan and allowance (`userId` is theirs), never the shared omp
 * credential's or another person's.
 *
 *   GET /api/tenant/usage/conversation/:conversationId
 *
 * One conversation's cost for the signed-in person, over all time (LOR-724): the same aggregation as the `conversation`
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
 * provider lists stays unknown and billed. Nothing stored is rewritten. See `docs/usage.md`.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const { logger, USAGE_GROUP_BY } = require('@librechat/data-schemas');
const { modelProviderIndex, legacyChatProvider } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { getTransactionsConfig } = require('@librechat/api');
const { accessOf } = require('~/server/services/tenantAccess');
const { listRuns } = require('~/server/services/TenantDispatchClient');
const { runLedger } = require('~/server/services/tenantRunLedger');
const db = require('~/models');

const router = express.Router();

const DEFAULT_PUSH_DIR = '/app/tenant-push';
const WINDOWS_FILE = 'usage-windows.json';
const DEFAULT_ALERTS = [0.8, 0.95];

const DAY_MS = 24 * 3600_000;
const DEFAULT_WINDOW_DAYS = 30;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
/** The shape of a conversation id the head sends: a UUID, the one dispatch and `tenantRuns.js` accept. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `from` of a conversation's whole history. */
const EPOCH = new Date(0);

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

/** `{ key -> label }` for the dimensions whose names are the installation's own: people and voices. */
async function labelsOf(groupBy, keys) {
  const present = keys.filter((key) => key != null);
  if (present.length === 0) {
    return new Map();
  }
  try {
    if (groupBy === 'voice') {
      const agents = await mongoose.models.Agent?.find({ id: { $in: present } })
        .select('id name')
        .lean();
      return new Map((agents ?? []).map((agent) => [agent.id, agent.name]));
    }
    if (groupBy === 'person') {
      const users = await mongoose.models.User?.find({ _id: { $in: present } })
        .select('name username email')
        .lean();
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
    billableCostUsd: Math.round((sums.costUsd - subscriptionCostUsd) * 1e6) / 1e6,
    /** The part of `costUsd` coding agents spent, and the part of that which a plan covered (LOR-724). */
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
  /** Before LOR-698 the one chat endpoint was `anthropic`: an untagged row of an unlisted model ran there. */
  legacyProvider: legacyChatProvider(),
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

  try {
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
    );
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

/** The whole of a conversation's ledger rows as the person has them, with the conversation's own ended agents written first. */
router.get('/conversation/:conversationId', requireJwtAuth, async (req, res) => {
  const { conversationId } = req.params;
  if (!CONVERSATION_ID.test(conversationId)) {
    return res.status(400).json({ code: 'invalid', reason: 'malformed conversation id' });
  }
  const userId = String(req.user?.id ?? '');
  if (!OBJECT_ID.test(userId)) {
    return res.status(401).json({ code: 'unauthorized', reason: 'no signed-in person' });
  }

  /** An agent that ended since the runs list was last read is not in the ledger yet: write it now, so the total has it. */
  if (process.env.TENANT_DISPATCH_ENABLED === 'true') {
    try {
      const runs = await listRuns(req.user, { conversationId });
      await runLedger().ingest(req.user, runs, {
        transactions: getTransactionsConfig(req.config),
      });
    } catch (error) {
      logger.warn('[tenant/usage] could not write the conversation agents to the ledger', error);
    }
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
