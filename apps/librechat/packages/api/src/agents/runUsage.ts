import type { TransactionData } from '@librechat/data-schemas';
import type { TTransactionsConfig } from 'librechat-data-provider';
import type { PricingFns } from './transactions';
import { prepareStructuredTokenSpend, prepareTokenSpend } from './transactions';
import { ledgerTags, resolveModelProvider } from './ledger';

/** The provider kind of a coding-agent run whose model the registry does not list. */
export const CODING_AGENT_PROVIDER_KIND = 'coding-agent';
/** The provider id of a coding-agent run whose model the registry does not list. */
export const CODING_AGENT_PROVIDER_ID = 'omp';
/** The `context` of a coding-agent run's rows. */
export const CODING_AGENT_CONTEXT = 'coding-agent';

/** What the dispatch server reports when a run ends (`usage` on the run record and in `run.ended`). */
export interface RunUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Tokens read from the prompt cache, on top of `inputTokens`. */
  cachedTokens?: number | null;
  /** Tokens written to the prompt cache, on top of `inputTokens`. */
  cachedWriteTokens?: number | null;
  /** What the agent itself says the run cost; null or absent when it said nothing. */
  costUsd?: number | null;
  model?: string | null;
}

export interface RunLedgerInput {
  /** The person who owns the run (a head user id). */
  user: string;
  /** The run's identifier: the idempotency key of its rows. */
  runId: string;
  conversationId?: string | null;
  /** The conversation's `chatProjectId`. */
  projectId?: string | null;
  usage: RunUsage;
  pricing: PricingFns;
  transactions?: Partial<TTransactionsConfig>;
  /** The LibreChat endpoint the run's model is served on, when the record says; else the registry is scanned. */
  endpoint?: string | null;
  /** `TENANT_MODEL_PROVIDERS`, defaulting to the process environment. */
  providers?: string;
}

const CREDITS_PER_USD = 1e6;

const count = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * The ledger rows of a finished coding-agent run: a prompt row and a completion row tagged with the run, its
 * conversation and project, priced by the fork's own table. When the agent reported a `costUsd` it is the truth:
 * the rows are scaled so their credits sum to it, split in proportion to what the table prices each side at (by
 * token share when the table prices neither). No balance is touched: a coding agent's spend is the ledger's alone.
 * An empty list when the run used no tokens and cost nothing, or when transactions are off.
 */
export function prepareRunLedgerDocs(input: RunLedgerInput): TransactionData[] {
  const { usage, runId } = input;
  const prompt = count(usage.inputTokens);
  const cacheRead = count(usage.cachedTokens);
  const cacheWrite = count(usage.cachedWriteTokens);
  const completion = count(usage.outputTokens);
  const reported = usage.costUsd;
  const hasCost = typeof reported === 'number' && Number.isFinite(reported) && reported > 0;
  if (prompt + cacheRead + cacheWrite + completion === 0 && !hasCost) {
    return [];
  }
  const model = usage.model || undefined;
  const mapped = resolveModelProvider(
    model,
    input.endpoint,
    input.providers ?? process.env.TENANT_MODEL_PROVIDERS,
  );
  const tags = ledgerTags(
    { projectId: input.projectId, runId },
    model,
    input.endpoint,
    input.providers,
  );
  const txData = {
    user: input.user,
    context: CODING_AGENT_CONTEXT,
    conversationId: input.conversationId ?? (undefined as unknown as string),
    model,
    transactions: input.transactions,
    ...tags,
    providerId: mapped.providerId ?? CODING_AGENT_PROVIDER_ID,
    providerKind: mapped.providerKind ?? CODING_AGENT_PROVIDER_KIND,
  };

  const entries =
    cacheRead > 0 || cacheWrite > 0
      ? prepareStructuredTokenSpend(
          txData,
          {
            promptTokens: { input: prompt, write: cacheWrite, read: cacheRead },
            completionTokens: completion,
          },
          input.pricing,
        )
      : prepareTokenSpend(
          txData,
          { promptTokens: prompt, completionTokens: completion },
          input.pricing,
        );

  if (hasCost && entries.length > 0) {
    const target = (reported as number) * CREDITS_PER_USD;
    const priced = entries.map((entry) => Math.abs(entry.tokenValue));
    const tokens = entries.map((entry) => Math.abs(entry.doc.rawAmount ?? 0));
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    /** What each row's share of the reported cost follows: the table's price, else the tokens, else the last row. */
    let weights = priced;
    if (sum(priced) === 0) {
      weights =
        sum(tokens) > 0
          ? tokens
          : entries.map((_, index) => (index === entries.length - 1 ? 1 : 0));
    }
    const weightTotal = sum(weights);
    const scale = sum(priced) > 0 ? target / sum(priced) : 1;
    entries.forEach((entry, index) => {
      entry.doc.tokenValue = -target * (weights[index] / weightTotal);
      entry.doc.rate = (entry.doc.rate ?? 0) * scale;
      if (entry.doc.rateDetail) {
        entry.doc.rateDetail = Object.fromEntries(
          Object.entries(entry.doc.rateDetail).map(([key, rate]) => [key, rate * scale]),
        );
      }
    });
  }
  return entries.map((entry) => entry.doc);
}
