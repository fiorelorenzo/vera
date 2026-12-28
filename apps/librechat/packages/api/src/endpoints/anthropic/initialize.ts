import { EModelEndpoint, AuthKeys } from 'librechat-data-provider';
import type {
  InitializeResultBase,
  AnthropicConfigOptions,
  ProviderInitializeParams,
} from '~/types';
import { loadAnthropicVertexCredentials, getVertexCredentialOptions } from './vertex';
import { checkUserKeyExpiry, isEnabled, mergeHeaders, subscriptionFetch } from '~/utils';
import { markOwnKey, ownKeyFor, spendsOwnKeyOnly } from '~/utils/ownKey'; // TENANT-ONLY
import { initializeOwnVendor } from '../ownVendor'; // TENANT-ONLY
import { resolveEndpointRuntime } from '~/types';
import { getLLMConfig } from './llm';

/**
 * Initializes Anthropic endpoint configuration.
 * Supports both direct API key authentication and Google Cloud Vertex AI.
 *
 * @param params - Configuration parameters
 * @returns Promise resolving to Anthropic configuration options
 * @throws Error if API key is not provided (when not using Vertex AI)
 */
export async function initializeAnthropic(
  params: ProviderInitializeParams,
): Promise<InitializeResultBase> {
  const { endpoint, model_parameters, db, signal } = params;
  const { appConfig, user, requestBody } = resolveEndpointRuntime(params);
  /** TENANT-ONLY: a person account's client is their own key at the vendor's address, from nothing configured here. */
  if (user != null && spendsOwnKeyOnly(user)) {
    return initializeOwnVendor({
      user,
      endpoint,
      modelParameters: model_parameters,
      signal: params.signal,
    });
  }
  const { ANTHROPIC_API_KEY, ANTHROPIC_REVERSE_PROXY, PROXY } = process.env;
  const { key: expiresAt } = requestBody;

  let credentials: Record<string, unknown> = {};
  let vertexOptions: { region?: string; projectId?: string } | undefined;
  /** TENANT-ONLY: the person's own key, which stands in for the installation's. */
  let ownKey: string | undefined;

  /** @type {undefined | import('librechat-data-provider').TVertexAIConfig} */
  const vertexConfig = appConfig?.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig;

  // Check for Vertex AI configuration: YAML config takes priority over env var
  // When vertexConfig exists and enabled is not explicitly false, Vertex AI is enabled
  const useVertexAI =
    (vertexConfig && vertexConfig.enabled !== false) || isEnabled(process.env.ANTHROPIC_USE_VERTEX);

  if (useVertexAI) {
    // Load credentials with optional YAML config overrides
    const credentialOptions = vertexConfig ? getVertexCredentialOptions(vertexConfig) : undefined;
    credentials = await loadAnthropicVertexCredentials(credentialOptions);

    // Store vertex options for client creation
    if (vertexConfig) {
      vertexOptions = {
        region: vertexConfig.region,
        projectId: vertexConfig.projectId,
      };
    }
  } else {
    const isUserProvided = ANTHROPIC_API_KEY === 'user_provided';
    ownKey = await ownKeyFor({
      user,
      endpoint,
      model: model_parameters?.model as string,
      signal,
    });

    const anthropicApiKey =
      ownKey ??
      (isUserProvided
        ? await db.getUserKey({ userId: user?.id ?? '', name: EModelEndpoint.anthropic })
        : ANTHROPIC_API_KEY);

    if (!anthropicApiKey) {
      throw new Error('Anthropic API key not provided. Please provide it again.');
    }

    if (expiresAt && isUserProvided) {
      checkUserKeyExpiry(expiresAt, EModelEndpoint.anthropic);
    }

    credentials[AuthKeys.ANTHROPIC_API_KEY] = anthropicApiKey;
  }

  const anthropicConfig = appConfig?.endpoints?.[EModelEndpoint.anthropic];
  const allConfig = appConfig?.endpoints?.all;

  const headers = mergeHeaders(allConfig?.headers, anthropicConfig?.headers);

  const clientOptions: AnthropicConfigOptions = {
    proxy: PROXY ?? undefined,
    reverseProxyUrl: ANTHROPIC_REVERSE_PROXY ?? undefined,
    modelOptions: {
      ...(model_parameters ?? {}),
      user: user?.id,
    },
    ...(headers && { headers }),
    // Pass Vertex AI options if configured
    ...(vertexOptions && { vertexOptions }),
    // Pass full Vertex AI config including model mappings
    ...(vertexConfig && { vertexConfig }),
  };

  const result = getLLMConfig(credentials, clientOptions);
  if (ownKey != null) {
    markOwnKey(result.llmConfig);
  }

  /**
   * TENANT-ONLY: a subscription model (Claude through the subscription proxy) carries the person's prefix in the `model` of
   * every request. The Anthropic client's `fetch` is the last step before the wire, so thinking, prompt caching and the
   * other Anthropic-only parameters are built as for any Anthropic call and only `model` changes (docs/develop/head/settings.md, "The subscription prefix").
   */
  const prefixedFetch = subscriptionFetch({
    endpoint,
    user,
    baseFetch: result.llmConfig.clientOptions?.fetch as Parameters<
      typeof subscriptionFetch
    >[0]['baseFetch'],
  });
  if (prefixedFetch != null) {
    result.llmConfig.clientOptions = {
      ...result.llmConfig.clientOptions,
      fetch: prefixedFetch as NonNullable<typeof result.llmConfig.clientOptions>['fetch'],
    };
  }

  if (anthropicConfig?.streamRate != null) {
    result.llmConfig._lc_stream_delay = anthropicConfig.streamRate;
  }

  if (allConfig?.streamRate != null) {
    result.llmConfig._lc_stream_delay = allConfig.streamRate;
  }

  return result;
}
