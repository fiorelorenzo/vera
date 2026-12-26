// The model test of an install that starts on Bedrock or on an OpenAI-compatible endpoint (docs/self-host/install.md, "The command"): one tiny call to each model the tenant about to be written names,
// before anything is written. A wrong region, address, key or model id stops the install with a sentence.
//
// Bedrock is asked by the check `veractl doctor` runs (`providers/bedrock-check.mjs`), with the host's instance role. A compatible endpoint is asked with the client the services use, not with the
// connector-guarded test of Settings (`services/settings/model-test.mjs`): the address is the operator's own, typed on the machine, and a model server on a private address is what this is for.
import { checkBedrockModels } from "../providers/bedrock-check.mjs";
import { createProviderClient } from "../providers/provider-client.mjs";
import { splitModelRef } from "../providers/model-providers.mjs";

/** A local model may be loading its weights on its first call. */
export const MODEL_CHECK_TIMEOUT_MS = 120_000;

/**
 * @param {{ models: { providers: object[], routing: { chat: string, memoryAgent: string } } }} tenant - what `buildTenant` made: one provider.
 * @param {{ key?: string, fetchImpl?: typeof fetch, aws?: object }} [deps] - `key`: the endpoint's key (Bedrock takes the host's instance role instead).
 */
export async function checkStartModels(tenant, { key, fetchImpl, aws } = {}) {
  const provider = { ...tenant.models.providers[0], credential: tenant.models.providers[0].credential ?? null };
  const modelIds = [...new Set([tenant.models.routing.chat, tenant.models.routing.memoryAgent].map((ref) => splitModelRef(ref).modelId))];
  const stop = (model, why) => new Error(`install: the model ${model} did not answer, so nothing was written: ${why}`);
  if (provider.kind === "bedrock") {
    const { models } = await checkBedrockModels({ provider, modelIds, fetchImpl, aws: { cache: new Map(), ...aws } });
    const failed = models.find((model) => !model.ok);
    if (failed) throw stop(failed.model, failed.reason);
    return;
  }
  const client = createProviderClient({ provider, readCredential: () => key, fetchImpl });
  for (const model of modelIds) {
    try {
      // Room to answer: a model that thinks first spends tokens before its first word.
      await client.call({ model, messages: [{ role: "user", content: "ping" }], maxTokens: 512, timeoutMs: MODEL_CHECK_TIMEOUT_MS });
    } catch (err) {
      throw stop(model, `${err.message}. Check --base-url, --chat-model, --titles-model and the key`);
    }
  }
}
