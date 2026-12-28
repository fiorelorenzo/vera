/**
 * TENANT-ONLY. The model client of a person account: their own key at the vendor's own address (`utils/ownVendors.ts`), built from nothing
 * the installation configured. The SDKs' environment fallbacks for a second credential or an account are switched off.
 */
import { AuthKeys, EModelEndpoint } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { InitializeResultBase } from '~/types';
import { getLLMConfig } from './anthropic/llm';
import { getGoogleConfig } from './google/llm';
import { getOpenAIConfig } from './openai/config';
import { markOwnKey, ownKeyFor } from '~/utils/ownKey';
import { OWN_VENDORS } from '~/utils/ownVendors';

/** The client options of `endpoint` with `key`, at the vendor's address. */
export function ownVendorConfig(
  endpoint: string,
  key: string,
  modelOptions: Record<string, unknown>,
  user?: Partial<IUser> | null,
): InitializeResultBase {
  const { url } = OWN_VENDORS[endpoint];
  const proxy = process.env.PROXY || undefined;
  if (endpoint === EModelEndpoint.anthropic) {
    const result = getLLMConfig(
      { [AuthKeys.ANTHROPIC_API_KEY]: key },
      { proxy, reverseProxyUrl: url, modelOptions },
    ) as InitializeResultBase;
    const llmConfig = result.llmConfig as { clientOptions?: Record<string, unknown> };
    llmConfig.clientOptions = { ...llmConfig.clientOptions, baseURL: url, authToken: null };
    return result;
  }
  if (endpoint === EModelEndpoint.google) {
    return getGoogleConfig(
      { [AuthKeys.GOOGLE_API_KEY]: key },
      { proxy, reverseProxyUrl: url, modelOptions },
    ) as InitializeResultBase;
  }
  const result: InitializeResultBase = getOpenAIConfig(
    key,
    {
      proxy,
      reverseProxyUrl: url,
      streaming: true,
      requestIdentity: { userId: user?.id, tenantId: user?.tenantId },
      modelOptions,
    },
    endpoint,
  );
  result.configOptions = { ...result.configOptions, organization: null, project: null };
  return result;
}

/** What an endpoint initializer answers for a person account: their client, or the typed refusal of `ownKeyFor`. */
export async function initializeOwnVendor({
  user,
  endpoint,
  modelParameters,
  signal,
}: {
  user: Partial<IUser>;
  endpoint: string;
  modelParameters?: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<InitializeResultBase> {
  const model = modelParameters?.model as string | undefined;
  const key = (await ownKeyFor({ user, endpoint, model, signal })) as string;
  const result = ownVendorConfig(endpoint, key, { ...modelParameters, user: user.id }, user);
  markOwnKey(result.llmConfig as object, { user, endpoint, model });
  return result;
}
