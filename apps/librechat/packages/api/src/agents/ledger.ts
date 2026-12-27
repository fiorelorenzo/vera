import { logger } from '@librechat/data-schemas';

/** What a ledger row was for: the voice, the project, the provider that served it and the run it belongs to. */
export interface LedgerTags {
  agentId: string | null;
  projectId: string | null;
  providerId: string | null;
  providerKind: string | null;
  /** Set only on a coding-agent run's rows; a chat turn has none. */
  runId: string | null;
  /** TENANT-ONLY: set where the person's own API key paid the row. */
  ownKey?: true;
}

/** What a caller knows about a turn; the provider is derived from the row's own model. */
export interface LedgerContext {
  agentId?: string | null;
  /** The conversation's `chatProjectId`. */
  projectId?: string | null;
  runId?: string | null;
  /** The LibreChat endpoint the voice's model is served on (a custom endpoint's name), not the SDK's wire protocol; a subagent row's own `provider` wins over it. */
  endpoint?: string | null;
  /** TENANT-ONLY: agent id -> the endpoint name that agent is served on, so a subagent row (whose own `provider` is the SDK's wire protocol) resolves its provider by endpoint. */
  endpointByAgentId?: Map<string, string>;
  /** TENANT-ONLY: the request's record of the providers the person's own key answered for (`ownKeyRecordOf`). */
  ownKeyProviders?: readonly string[];
}

export interface ModelProvider {
  providerId: string | null;
  providerKind: string | null;
}

type ModelProviderMap = Map<string, Map<string, { providerId: string; providerKind: string }>>;

const UNKNOWN_PROVIDER: ModelProvider = Object.freeze({ providerId: null, providerKind: null });

let parsed: { raw: string | undefined; map: ModelProviderMap } = { raw: undefined, map: new Map() };

/**
 * The rendered `TENANT_MODEL_PROVIDERS`: `{ "<endpoint>": { "<model id>": { providerId, providerKind } } }`, the
 * endpoint being the agent's `provider` as the head records it (`anthropic`, `openAI`, `google`, `bedrock`, a custom
 * endpoint's name). One model id may be served by two providers on two endpoints. A missing, unparsable or malformed
 * value is the empty map, so a row whose provider cannot be resolved carries null, never a guess. Parsed once per value.
 */
function modelProviders(raw: string | undefined): ModelProviderMap {
  if (parsed.raw === raw) {
    return parsed.map;
  }
  const map: ModelProviderMap = new Map();
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const value: unknown = JSON.parse(raw);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const [endpoint, models] of Object.entries(value)) {
          if (models === null || typeof models !== 'object' || Array.isArray(models)) {
            continue;
          }
          const entries: ModelProviderMap extends Map<string, infer V> ? V : never = new Map();
          for (const [model, entry] of Object.entries(models)) {
            const { providerId, providerKind } = (entry ?? {}) as Partial<ModelProvider>;
            if (typeof providerId === 'string' && typeof providerKind === 'string') {
              entries.set(model, { providerId, providerKind });
            }
          }
          map.set(endpoint, entries);
        }
      }
    } catch (error) {
      logger.warn(
        '[ledger] TENANT_MODEL_PROVIDERS is not valid JSON; rows carry no provider',
        error,
      );
    }
  }
  parsed = { raw, map };
  return map;
}

/**
 * The provider that serves `model` on `endpoint`, or nulls when the registry does not list it. An endpoint the
 * registry does not know (or none given) falls back to the first endpoint that lists the model; a known endpoint
 * that does not list it is not second-guessed.
 */
export function resolveModelProvider(
  model: string | null | undefined,
  endpoint?: string | null,
  raw: string | undefined = process.env.TENANT_MODEL_PROVIDERS,
): ModelProvider {
  if (typeof model !== 'string' || model === '') {
    return UNKNOWN_PROVIDER;
  }
  const map = modelProviders(raw);
  const known = typeof endpoint === 'string' ? map.get(endpoint) : undefined;
  if (known) {
    return known.get(model) ?? UNKNOWN_PROVIDER;
  }
  for (const models of map.values()) {
    const entry = models.get(model);
    if (entry) {
      return entry;
    }
  }
  return UNKNOWN_PROVIDER;
}

/**
 * Every model the registry lists, flattened to the provider that serves it, whatever the endpoint: for a row that was
 * written before the tags existed and carries only its model (the usage API resolves it at read time, nothing is
 * stored). A model listed on two endpoints takes the first endpoint's provider, the same scan order
 * `resolveModelProvider` uses when it has no endpoint. A model the registry does not list is absent.
 */
export function modelProviderIndex(
  raw: string | undefined = process.env.TENANT_MODEL_PROVIDERS,
): Record<string, { providerId: string; providerKind: string }> {
  const index: Record<string, { providerId: string; providerKind: string }> = Object.create(null);
  for (const models of modelProviders(raw).values()) {
    for (const [model, entry] of models) {
      if (!(model in index)) {
        index[model] = entry;
      }
    }
  }
  return index;
}

/**
 * The provider that renders to LibreChat's `anthropic` endpoint, or undefined. Vera used to render only that
 * endpoint, so an untagged ledger row whose model no provider lists belongs to it.
 */
export function legacyChatProvider(
  raw: string | undefined = process.env.TENANT_MODEL_PROVIDERS,
): { providerId: string; providerKind: string } | undefined {
  const [first] = modelProviders(raw).get('anthropic')?.values() ?? [];
  return first;
}

/** The five ledger tags of one row: what the caller knows plus the provider of the row's own endpoint and model. */
export function ledgerTags(
  context: LedgerContext | null | undefined,
  model: string | null | undefined,
  endpoint?: string | null,
  raw?: string,
): LedgerTags {
  const provider = resolveModelProvider(
    model,
    endpoint ?? context?.endpoint,
    raw ?? process.env.TENANT_MODEL_PROVIDERS,
  );
  const tags: LedgerTags = {
    agentId: context?.agentId || null,
    projectId: context?.projectId || null,
    providerId: provider.providerId,
    providerKind: provider.providerKind,
    runId: context?.runId || null,
  };
  /** TENANT-ONLY: a summary or a title may run on another endpoint than the voice's: its provider is then read by the model alone. */
  const own = context?.ownKeyProviders;
  if (own != null && own.length > 0) {
    const paidBy = provider.providerId ?? resolveModelProvider(model, null, raw).providerId;
    if (paidBy != null && own.includes(paidBy)) {
      tags.ownKey = true;
    }
  }
  return tags;
}
