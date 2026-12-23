// The model test of an install that starts on Bedrock or on an OpenAI-compatible endpoint (docs/install.md, "The command"): one tiny call to each model the tenant about to be written names,
// made with the client the services use (`provider-client.mjs`), before anything is written. A wrong region, address, key or model id stops the install with a sentence.
//
// Not the connector-guarded test of Settings (`services/settings/model-test.mjs`): the address is the operator's own, typed on the machine, and a model server on a private address is what
// this is for.
import { createProviderClient } from "../providers/provider-client.mjs";
import { splitModelRef } from "../providers/model-providers.mjs";

/** A local model may be loading its weights on its first call. */
export const MODEL_CHECK_TIMEOUT_MS = 120_000;

const WHAT_TO_CHECK = {
  bedrock: "--region, --chat-model, --titles-model and what the instance role may invoke",
  "openai-compatible": "--base-url, --chat-model, --titles-model and the key",
};

/**
 * @param {{ models: { providers: object[], routing: { chat: string, memoryAgent: string } } }} tenant - what `buildTenant` made: one provider.
 * @param {{ key?: string, fetchImpl?: typeof fetch, aws?: object }} [deps] - `key`: the endpoint's key (Bedrock takes the host's instance role instead).
 */
export async function checkStartModels(tenant, { key, fetchImpl, aws } = {}) {
  const [provider] = tenant.models.providers;
  const client = createProviderClient({ provider: { ...provider, credential: provider.credential ?? null }, readCredential: () => key, fetchImpl, aws: { cache: new Map(), ...aws } });
  for (const model of new Set([tenant.models.routing.chat, tenant.models.routing.memoryAgent].map((ref) => splitModelRef(ref).modelId))) {
    try {
      await client.call({ model, messages: [{ role: "user", content: "ping" }], maxTokens: 16, timeoutMs: MODEL_CHECK_TIMEOUT_MS });
    } catch (err) {
      // A newer OpenAI or Azure model refuses `max_tokens` and names its replacement: it is there, and it took the key.
      if (provider.kind === "openai-compatible" && err.status === 400 && err.message.includes("max_completion_tokens")) continue;
      throw new Error(`install: the model ${model} did not answer, so nothing was written: ${err.message}. Check ${WHAT_TO_CHECK[provider.kind]}`);
    }
  }
}
