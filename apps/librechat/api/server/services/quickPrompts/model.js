/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * The one model call the quick prompts job makes: a short completion on the model the tenant names
 * (`models.services.quickPrompts`, by default the title model), reached the way the head reaches any model: the LibreChat endpoint
 * the reference names (`TENANT_MODEL_PROVIDERS`, `tenantModel.resolveRef`), its own credentials and options (`getProviderConfig`,
 * what a conversation's title uses), with no person's request behind it. The request handed to the endpoint is a plain object
 * carrying the person, the app configuration and an empty body.
 *
 * A model on a plan (`subscription`) is called as the person's own turn would be, with an account the Settings service gives that person;
 * a person with none is skipped (`no_account`). The call is metered in
 * the ledger like any other, under `context: 'quick-prompts'`, with no conversation. Nothing the model answers is logged.
 */
const { logger } = require('@librechat/data-schemas');
const { initializeModel } = require('@librechat/agents');
const {
  getProviderConfig,
  omitTitleOptions,
  createSafeUser,
  getBalanceConfig,
  getTransactionsConfig,
  ledgerTags,
  accountPrefixes,
  countTokens,
} = require('@librechat/api');
const { inputTokensIncludesCache } = require('librechat-data-provider');
const { effortModels, resolveRef } = require('~/server/services/tenantModel');
const { getAppConfig } = require('~/server/services/Config/app');
const db = require('~/models');

/**
 * The answer is a handful of short lines (about 200 tokens at four prompts), but a model that thinks before it answers spends the
 * same ceiling on its thinking: at 600, Haiku 5.5 on a plan spent all of it thinking and returned no text at all (measured
 * 2026-11-30, `stop_reason: max_tokens`; with room it used about 1,000). The ceiling is room, not a target.
 */
const MAX_OUTPUT_TOKENS = 4096;
const TIMEOUT_MS = 60_000;

class ModelUnavailableError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ModelUnavailableError';
    this.code = code;
  }
}

/** The text of a model answer, whatever shape the provider's content has. */
function textOf(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        return typeof part?.text === 'string' ? part.text : '';
      })
      .join('');
  }
  return '';
}

/**
 * The token counts of an answer, whatever the provider calls them. `promptTokens` is the whole prompt: a provider whose
 * `input_tokens` leaves out what was written to or read from the cache (Bedrock) has it added.
 */
function usageOf(response, provider) {
  const meta = response?.usage_metadata;
  if (meta != null) {
    /** What was written to and read from the cache is billed at its own rates. */
    const cacheWrite = meta.input_token_details?.cache_creation ?? 0;
    const cacheRead = meta.input_token_details?.cache_read ?? 0;
    const uncounted = inputTokensIncludesCache(provider) ? 0 : cacheWrite + cacheRead;
    return {
      promptTokens: (meta.input_tokens ?? 0) + uncounted,
      completionTokens: meta.output_tokens ?? 0,
      ...(cacheWrite || cacheRead ? { cacheWrite, cacheRead } : {}),
    };
  }
  const raw = response?.response_metadata?.usage ?? response?.response_metadata?.tokenUsage ?? {};
  return {
    promptTokens: raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokens ?? 0,
    completionTokens: raw.output_tokens ?? raw.completion_tokens ?? raw.completionTokens ?? 0,
  };
}

/**
 * The LangChain client of `target` for `person`, as a turn of theirs would build it: `user` is the object its requests are made
 * for, so the accounts `keepRoute` puts on it are the ones the next request spends.
 */
async function clientFor(request, person, target) {
  const appConfig = await getAppConfig({ baseOnly: true });
  const safeUser = createSafeUser(person);
  const req = { user: safeUser, config: appConfig, body: {}, headers: {}, query: {}, params: {} };
  const providerConfig = getProviderConfig({ provider: target.endpoint, appConfig });
  const options = await providerConfig.getOptions({
    req,
    endpoint: target.endpoint,
    /* `quick`: the least thinking this model offers, for a call a person waits for. Nothing for a model with no such setting. */
    model_parameters: {
      model: target.modelId,
      ...(request.quick === true ? effortModels()[request.model]?.quick : {}),
    },
    db: { getUserKey: db.getUserKey, getUserKeyValues: db.getUserKeyValues },
  });
  const provider = options.provider ?? providerConfig.overrideProvider;
  const clientOptions = Object.fromEntries(
    Object.entries({ ...(options.llmConfig ?? {}) }).filter(([key]) => !omitTitleOptions.has(key)),
  );
  // The Anthropic carrier holds client construction options (headers, guarded fetch), not generation parameters: it stays.
  if (options.llmConfig?.clientOptions != null) {
    clientOptions.clientOptions = options.llmConfig.clientOptions;
  }
  delete clientOptions.maxTokens;
  if (clientOptions.modelKwargs != null) {
    const kwargs = { ...clientOptions.modelKwargs };
    delete kwargs.max_completion_tokens;
    delete kwargs.max_output_tokens;
    clientOptions.modelKwargs = kwargs;
  }
  if (options.configOptions) {
    clientOptions.configuration = options.configOptions;
  }
  const ceiling = request.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
  // The ceiling goes where the provider reads it, as the activity labels do: GPT-5 and later refuse `max_tokens`.
  if (/\bgpt-[5-9](?:\.\d+)?\b/i.test(target.modelId)) {
    clientOptions.modelKwargs = {
      ...(clientOptions.modelKwargs ?? {}),
      [clientOptions.useResponsesApi === true ? 'max_output_tokens' : 'max_completion_tokens']:
        ceiling,
    };
  } else if (provider === 'google' || provider === 'vertexai') {
    clientOptions.maxOutputTokens = ceiling;
  } else if (!/\bo[1-9](?:[-.]|\b)/i.test(target.modelId)) {
    clientOptions.maxTokens = ceiling;
  }
  if (request.noRetry === true) {
    clientOptions.maxRetries = 0;
    if (clientOptions.clientOptions != null) {
      clientOptions.clientOptions = { ...clientOptions.clientOptions, maxRetries: 0 };
    }
  }
  const model = initializeModel({
    provider,
    clientOptions: { ...clientOptions, streaming: false },
  });
  return { model, appConfig, provider, user: safeUser };
}

/**
 * One completion for `user`.
 * @param {{ system: string, user: string, model: string, context?: string, signal?: AbortSignal, quick?: boolean, maxOutputTokens?: number,
 *   ledger?: { conversationId?: string, messageId?: string, agentId?: string, projectId?: string } }} request `model` is a reference,
 * `<provider id>/<model id>`; `context` names the ledger row (`quick-prompts` by default) and the service in a refusal; `signal`
 * stops the call early, on top of the 60 second ceiling; `noRetry` has the client try once, whatever it would retry by itself; `quick` has it think as little as it can; `maxOutputTokens` raises the
 * ceiling of a long answer; `ledger` files the row under a turn
 * @param {{ _id?: unknown, id?: string, email?: string, role?: string }} person
 * @param {Function} [routes] the accounts a person may spend (the Settings service's route), injectable for a spec
 * @returns {Promise<{ text: string, usage: { promptTokens: number, completionTokens: number }, model: string, endpoint: string,
 *   provider: string }>}
 */
async function completeForPerson(request, person, routes = accountPrefixes) {
  const context = request.context ?? 'quick-prompts';
  const target = resolveRef(request.model);
  if (target == null) {
    throw new ModelUnavailableError(
      `the model "${request.model}" names no model of a provider this tenant declares`,
      'no_model',
    );
  }
  if (target.providerKind === 'subscription') {
    // A plan model is routed like the person's own chat turn: through the subscription proxy with an account the Settings service gives
    // THIS person (their signed identity, asked now). No account given to them means no call, never someone else's account.
    const prefixes = await routes({
      service: target.service ?? '',
      model: target.modelId,
      uid: String(person._id ?? person.id),
      email: String(person.email ?? ''),
    }).catch(() => null);
    if (prefixes == null || prefixes.length === 0) {
      throw new ModelUnavailableError(
        `the ${context} model is on a plan and this person has no account given for it`,
        'no_account',
      );
    }
  }
  const { model, appConfig, provider } = await clientFor(request, person, target);
  const signal =
    request.signal == null
      ? AbortSignal.timeout(TIMEOUT_MS)
      : AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  let response;
  try {
    response = await model.invoke(
      [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      { signal },
    );
  } catch (error) {
    if (signal.aborted && request.ledger != null) {
      await spendCutOff(request, person, target, appConfig, context);
    }
    throw error;
  }
  const usage = usageOf(response, provider);
  await spend(person, target, usage, appConfig, context, request.ledger).catch((error) => {
    logger.warn(`[${context}] the call could not be metered: ${error?.message ?? error}`);
  });
  return {
    text: textOf(response?.content),
    usage,
    model: target.modelId,
    endpoint: target.endpoint,
    provider,
  };
}

/**
 * A call of a turn that was cut off reports no usage, and the provider still read what it was sent: the ledger gets the prompt,
 * counted here.
 */
async function spendCutOff(request, person, target, appConfig, context) {
  try {
    const promptTokens = await countTokens(`${request.system}\n${request.user}`);
    await spend(
      person,
      target,
      { promptTokens, completionTokens: 0 },
      appConfig,
      context,
      request.ledger,
    );
  } catch (error) {
    logger.warn(`[${context}] the cut off call could not be metered: ${error?.message ?? error}`);
  }
}

/** One ledger row pair for the call, tagged with the provider that served it; with no `ledger` it groups under the person. */
async function spend(person, target, usage, appConfig, context, ledger = {}) {
  if (!usage.promptTokens && !usage.completionTokens) {
    return;
  }
  const cached = (usage.cacheWrite ?? 0) + (usage.cacheRead ?? 0);
  const record = cached > 0 ? db.spendStructuredTokens : db.spendTokens;
  await record(
    {
      user: String(person._id ?? person.id),
      model: target.modelId,
      context,
      conversationId: ledger.conversationId,
      messageId: ledger.messageId,
      balance: getBalanceConfig(appConfig),
      transactions: getTransactionsConfig(appConfig),
      ...ledgerTags(
        {
          endpoint: target.endpoint,
          agentId: ledger.agentId,
          projectId: ledger.projectId,
          ownKeyProviders: person.ownKeyAnswered, // TENANT-ONLY
        },
        target.modelId,
      ),
    },
    {
      promptTokens:
        cached > 0
          ? {
              input: Math.max(usage.promptTokens - cached, 0),
              write: usage.cacheWrite ?? 0,
              read: usage.cacheRead ?? 0,
            }
          : usage.promptTokens,
      completionTokens: usage.completionTokens,
    },
  );
}

module.exports = { completeForPerson, clientFor, spend, ModelUnavailableError, textOf, usageOf };
