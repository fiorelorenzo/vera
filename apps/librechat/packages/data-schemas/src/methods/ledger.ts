import type { PipelineStage } from 'mongoose';
import type { TransactionData } from '~/types';
import logger from '~/config/winston';

/** The ways the usage API folds the ledger. */
export const USAGE_GROUP_BY = [
  'person',
  'voice',
  'model',
  'provider',
  'project',
  'conversation',
  'job',
  'day',
] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BY)[number];

/**
 * Provider kinds whose spend is a plan the person already pays for: their rows are priced like any other
 * (what the same tokens would have cost on an API key) and flagged so a screen can say "would have cost".
 */
export const SUBSCRIPTION_PROVIDER_KINDS: readonly string[] = ['subscription', 'coding-agent'];

/**
 * Provider kinds that bill per token on a key. A coding-agent row (`coding-agent`) runs on the agent CLI's own sign-in,
 * a subscription, unless its model maps to one of these in the provider map.
 */
export const API_KEY_PROVIDER_KINDS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'openai-compatible',
  'bedrock',
  'vertex',
];

/** The kind a coding-agent row is tagged with (rows an earlier version wrote; they still count in what a person spent). */
const CODING_AGENT_KIND = 'coding-agent';

const DUPLICATE_KEY = 11000;

/**
 * TENANT-ONLY: the `context` of every row of the trial of an agent being made (`ownAgentTrial.js`), and what stands for its
 * agent and its conversation in the groupings: a trial is no chat of the person's.
 */
export const TRIAL_USAGE_CONTEXT = 'trial';
export const TRIAL_USAGE_KEY = 'agent-trial';

/** Credits a transaction's `tokenValue` is written in: one US dollar is this many (`computeUsageCostUSD`). */
const CREDITS_PER_USD = 1e6;

/** The provider that serves a model: what `TENANT_MODEL_PROVIDERS` says (`resolveModelProvider`, packages/api). */
export type UsageModelProviders = Record<string, { providerId: string; providerKind: string }>;

export interface UsageQuery {
  from: Date;
  to: Date;
  groupBy: UsageGroupBy;
  /** Only this person's rows (a head user id). Absent: everyone's. */
  user?: string;
  /**
   * Model id -> provider. A row written before the tags existed has no `providerKind`: it takes the provider of its
   * `model` from here, for the subscription flag and the `provider` grouping. A model absent from the map stays
   * unknown. Stored rows are never rewritten. Absent: untagged rows stay unknown.
   */
  modelProviders?: UsageModelProviders;
  /**
   * The provider an untagged row belongs to when its model is not in `modelProviders`: Vera used to render
   * one chat endpoint (LibreChat's `anthropic`), so such a row ran on the provider that renders to it today. A tagged
   * row is never re-attributed. Absent: those rows stay unknown.
   */
  legacyProvider?: UsageModelProviders[string];
  /** Only this conversation's rows, a person's chat turns and the coding agents they started from it. */
  conversationId?: string;
}

export interface UsageSums {
  /** Prompt tokens that were not served from or written to the cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** The part of `costUsd` spent on a subscription provider: what the plan covered, priced as an API key. */
  subscriptionCostUsd: number;
  /** Ledger rows folded in (a model call is a prompt row and a completion row). */
  rows: number;
  /** How many of those rows belong to a subscription provider. */
  subscriptionRows: number;
  /**
   * The part of `costUsd` a coding-agent run spent (rows with a `runId`; a chat turn has none), and the part of that
   * which `subscriptionCostUsd` also holds. What is left, `costUsd` minus `agentCostUsd`, is the head's own turns, so a
   * conversation's total is the sum of both and no second count exists.
   */
  agentCostUsd: number;
  agentSubscriptionCostUsd: number;
  /** TENANT-ONLY: the part of `costUsd` people paid with API keys of their own: not the installation's spend. */
  ownKeyCostUsd: number;
}

export interface UsageGroup extends UsageSums {
  /** The grouping value: a user id, an agent id, a model, a provider id, a project id, a conversation id, a job or a day
   * (`YYYY-MM-DD`, UTC). Null for rows the tag does not apply to (a chat turn has no project, say). */
  key: string | null;
}

export interface UsageReport {
  groups: UsageGroup[];
  totals: UsageSums;
}

const emptySums = (): UsageSums => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0,
  subscriptionCostUsd: 0,
  rows: 0,
  subscriptionRows: 0,
  agentCostUsd: 0,
  agentSubscriptionCostUsd: 0,
  ownKeyCostUsd: 0,
});

/** Money to the micro-dollar: summing thousands of tiny floats leaves noise past the sixth decimal. */
const micro = (value: number): number => Math.round(value * 1e6) / 1e6;

function roundSums<T extends UsageSums>(sums: T): T {
  return {
    ...sums,
    costUsd: micro(sums.costUsd),
    subscriptionCostUsd: micro(sums.subscriptionCostUsd),
    agentCostUsd: micro(sums.agentCostUsd),
    agentSubscriptionCostUsd: micro(sums.agentSubscriptionCostUsd),
    ownKeyCostUsd: micro(sums.ownKeyCostUsd),
  };
}

/** A row is untagged when it has no `providerKind` (written before providers were recorded, or the provider was unknown). */
const UNTAGGED = { $eq: [{ $ifNull: ['$providerKind', null] }, null] };

/** `field` of the provider listed for the row's `model`, null when no provider lists it. */
function providerOfModel(
  field: keyof UsageModelProviders[string],
  providers: UsageModelProviders | undefined,
): unknown {
  const branches = Object.entries(providers ?? {}).map(([model, provider]) => ({
    case: { $eq: ['$model', { $literal: model }] },
    then: { $literal: provider[field] },
  }));
  return branches.length > 0 ? { $switch: { branches, default: null } } : null;
}

/** `field` of the provider an untagged row belongs to: its model's, else the legacy one. */
function untaggedProvider(
  field: keyof UsageModelProviders[string],
  providers: UsageModelProviders | undefined,
  legacy: UsageModelProviders[string] | undefined,
): unknown {
  const byModel = providerOfModel(field, providers);
  const fallback = legacy ? { $literal: legacy[field] } : null;
  return byModel === null ? fallback : { $ifNull: [byModel, fallback] };
}

/**
 * The row's provider kind: its own tag, else the one its model (or the legacy provider) resolves to. A coding-agent
 * row is a subscription unless its model maps to an api-key provider.
 */
const kindOf = (providers?: UsageModelProviders, legacy?: UsageModelProviders[string]) => ({
  $cond: [
    UNTAGGED,
    untaggedProvider('providerKind', providers, legacy),
    {
      $cond: [
        { $eq: ['$providerKind', CODING_AGENT_KIND] },
        {
          $cond: [
            { $in: [providerOfModel('providerKind', providers), API_KEY_PROVIDER_KINDS] },
            providerOfModel('providerKind', providers),
            CODING_AGENT_KIND,
          ],
        },
        '$providerKind',
      ],
    },
  ],
});

/** What a row's tokens were for: the job a host service wrote (or the head's own memory agent), else a chat. */
const JOB_OF_ROW = {
  $switch: {
    branches: [
      { case: { $eq: ['$context', 'agent-draft'] }, then: '$context' },
      { case: { $in: ['$context', ['memory', 'memoryAgent']] }, then: 'memory' },
      {
        case: {
          $in: ['$context', ['skills', 'research', 'initiative', TRIAL_USAGE_CONTEXT]],
        },
        then: '$context',
      },
    ],
    default: 'chat',
  },
};

/** `field`, or for a trial's row what stands for it. */
const unlessTrial = (field: string) => ({
  $cond: [{ $eq: ['$context', TRIAL_USAGE_CONTEXT] }, TRIAL_USAGE_KEY, field],
});

function keyExpression(
  groupBy: UsageGroupBy,
  providers?: UsageModelProviders,
  legacy?: UsageModelProviders[string],
): unknown {
  switch (groupBy) {
    case 'person':
      return { $toString: '$user' };
    case 'voice':
      return unlessTrial('$agentId');
    case 'model':
      return '$model';
    case 'provider':
      return {
        $cond: [UNTAGGED, untaggedProvider('providerId', providers, legacy), '$providerId'],
      };
    case 'project':
      return '$projectId';
    case 'conversation':
      return unlessTrial('$conversationId');
    case 'job':
      return JOB_OF_ROW;
    case 'day':
      return { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } };
  }
}

/** `|field|`, zero when the row has none: every amount is stored negative (a spend subtracts from a balance). */
const abs = (field: string) => ({ $abs: { $ifNull: [field, 0] } });

/** The `Conversation` model's collection (mongoose's default name for it). */
const CONVERSATIONS_COLLECTION = 'conversations';

const SUM_FIELDS = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'costUsd',
  'subscriptionCostUsd',
  'rows',
  'subscriptionRows',
  'agentCostUsd',
  'agentSubscriptionCostUsd',
  'ownKeyCostUsd',
] as const;

/** One row's amounts to the group's sums: `$project`ed rows in, one document per `_id` out. */
const rowSums = () => ({
  input: { $sum: '$input' },
  output: { $sum: '$output' },
  cacheRead: { $sum: '$cacheRead' },
  cacheWrite: { $sum: '$cacheWrite' },
  costUsd: { $sum: '$costUsd' },
  subscriptionCostUsd: { $sum: { $cond: ['$subscription', '$costUsd', 0] } },
  rows: { $sum: 1 },
  subscriptionRows: { $sum: { $cond: ['$subscription', 1, 0] } },
  agentCostUsd: { $sum: { $cond: ['$agent', '$costUsd', 0] } },
  agentSubscriptionCostUsd: {
    $sum: { $cond: [{ $and: ['$agent', '$subscription'] }, '$costUsd', 0] },
  },
  ownKeyCostUsd: { $sum: { $cond: ['$ownKey', '$costUsd', 0] } },
});

/** Sums of already-folded groups: refolds them under a new `_id`. */
const groupSums = () =>
  Object.fromEntries(SUM_FIELDS.map((field) => [field, { $sum: `$${field}` }]));

/**
 * A row with no `agentId` (written before the tags existed) takes the voice of its conversation, `agent_id`, so
 * voice grouping does not lose the history. Cheap by construction: rows are folded per (conversation, person)
 * first, so the join is one lookup per distinct conversation of the period (the unique index on `conversationId`
 * serves it), not one per ledger row.
 */
function voiceStages(): PipelineStage[] {
  return [
    {
      $lookup: {
        from: CONVERSATIONS_COLLECTION,
        localField: '_id.conversationId',
        foreignField: 'conversationId',
        pipeline: [{ $project: { _id: 0, user: 1, agent_id: 1 } }],
        as: 'conversation',
      },
    },
    {
      $project: {
        key: {
          $ifNull: [
            '$_id.key',
            {
              $let: {
                vars: {
                  own: {
                    $filter: {
                      input: '$conversation',
                      cond: { $eq: [{ $toString: '$$this.user' }, '$_id.user'] },
                    },
                  },
                },
                in: { $arrayElemAt: ['$$own.agent_id', 0] },
              },
            },
          ],
        },
        ...Object.fromEntries(SUM_FIELDS.map((field) => [field, 1])),
      },
    },
    { $group: { _id: '$key', ...groupSums() } },
  ];
}

function usagePipeline(query: UsageQuery, userId?: unknown): PipelineStage[] {
  const isPrompt = { $eq: ['$tokenType', 'prompt'] };
  const voice = query.groupBy === 'voice';
  return [
    {
      $match: {
        createdAt: { $gte: query.from, $lt: query.to },
        tokenType: { $in: ['prompt', 'completion'] },
        ...(userId !== undefined && { user: userId }),
        ...(query.conversationId !== undefined && { conversationId: query.conversationId }),
      },
    },
    {
      $project: {
        key: keyExpression(query.groupBy, query.modelProviders, query.legacyProvider),
        ...(voice && {
          /** Only a row without a voice needs its conversation. */
          conversationId: {
            $cond: [
              { $eq: [{ $ifNull: ['$agentId', null] }, null] },
              { $ifNull: ['$conversationId', null] },
              null,
            ],
          },
          user: { $toString: '$user' },
        }),
        /** A structured prompt row splits its tokens in three fields; a plain one has only `rawAmount`. */
        input: {
          $cond: [
            isPrompt,
            {
              $cond: [
                { $eq: [{ $type: '$inputTokens' }, 'missing'] },
                abs('$rawAmount'),
                abs('$inputTokens'),
              ],
            },
            0,
          ],
        },
        cacheWrite: { $cond: [isPrompt, abs('$writeTokens'), 0] },
        cacheRead: { $cond: [isPrompt, abs('$readTokens'), 0] },
        output: { $cond: [isPrompt, 0, abs('$rawAmount')] },
        costUsd: { $divide: [abs('$tokenValue'), CREDITS_PER_USD] },
        subscription: {
          $in: [kindOf(query.modelProviders, query.legacyProvider), SUBSCRIPTION_PROVIDER_KINDS],
        },
        /** A coding agent's row carries its run; a chat turn's does not. */
        agent: { $ne: [{ $ifNull: ['$runId', null] }, null] },
        ownKey: { $eq: ['$ownKey', true] },
      },
    },
    voice
      ? {
          $group: {
            _id: {
              key: '$key',
              conversationId: '$conversationId',
              /** Only a conversation's own rows need the person, to pick the right conversation. */
              user: { $cond: [{ $eq: ['$conversationId', null] }, null, '$user'] },
            },
            ...rowSums(),
          },
        }
      : { $group: { _id: '$key', ...rowSums() } },
    ...(voice ? voiceStages() : []),
  ];
}

export function createLedgerMethods(mongoose: typeof import('mongoose')): {
  aggregateUsage: (query: UsageQuery) => Promise<UsageReport>;
  insertRunTransactions: (docs: TransactionData[]) => Promise<number>;
} {
  /**
   * The ledger folded by one dimension over `[from, to)`: tokens (input, output, cache read and write) and cost
   * in USD per group, plus totals over every group. Credit rows (a balance refill) never count. Groups come
   * sorted by cost, biggest first, except `day`, which runs oldest first. A row written before the tags existed
   * is read as what its model and conversation say (`UsageQuery.modelProviders`, the voice of its conversation).
   */
  async function aggregateUsage(query: UsageQuery): Promise<UsageReport> {
    const Transaction = mongoose.models.Transaction;
    const userId = query.user !== undefined ? new mongoose.Types.ObjectId(query.user) : undefined;
    const rows = await Transaction.aggregate<UsageSums & { _id: string | null }>(
      usagePipeline(query, userId),
    );
    const totals = emptySums();
    const groups: UsageGroup[] = rows.map(({ _id, ...sums }) => {
      for (const field of Object.keys(totals) as (keyof UsageSums)[]) {
        totals[field] += sums[field];
      }
      return roundSums({
        key: _id ?? null,
        input: sums.input,
        output: sums.output,
        cacheRead: sums.cacheRead,
        cacheWrite: sums.cacheWrite,
        costUsd: sums.costUsd,
        subscriptionCostUsd: sums.subscriptionCostUsd,
        rows: sums.rows,
        subscriptionRows: sums.subscriptionRows,
        agentCostUsd: sums.agentCostUsd,
        agentSubscriptionCostUsd: sums.agentSubscriptionCostUsd,
        ownKeyCostUsd: sums.ownKeyCostUsd,
      });
    });
    if (query.groupBy === 'day') {
      groups.sort((a, b) => String(a.key).localeCompare(String(b.key)));
    } else {
      groups.sort((a, b) => b.costUsd - a.costUsd || String(a.key).localeCompare(String(b.key)));
    }
    return { groups, totals: roundSums(totals) };
  }

  /**
   * Writes the ledger rows of a coding-agent run. A run enters the ledger once: a row whose
   * `(runId, tokenType, context)` is already there is a duplicate key, which is the "already ingested" answer and
   * not an error. Returns how many rows were new.
   */
  async function insertRunTransactions(docs: TransactionData[]): Promise<number> {
    if (!docs.length) {
      return 0;
    }
    const Transaction = mongoose.models.Transaction;
    let inserted = 0;
    for (const doc of docs) {
      try {
        await Transaction.create(doc);
        inserted += 1;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === DUPLICATE_KEY) {
          continue;
        }
        logger.error('[insertRunTransactions] Error inserting a run transaction doc:', error);
        throw error;
      }
    }
    return inserted;
  }

  return { aggregateUsage, insertRunTransactions };
}

export type LedgerMethods = ReturnType<typeof createLedgerMethods>;
