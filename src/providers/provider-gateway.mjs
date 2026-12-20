// The model calls of the internal services (`translate`, `complete`) through the provider registry.
//
// A service's model is the one `models.services.<id>.model` names (a `<provider id>/<model id>` reference), and the call goes where THAT
// MODEL sits, as the tenant's registry says (`models.providers[]`):
//
//   translate  the model of the `translation` service.
//   complete   the model of the service the caller names in `service` (the skills learner: `skills`).
//
//   provider kind                                       how the call is made
//   anthropic, openai, google, openai-compatible        the provider client, with the provider's key
//   bedrock                                             the provider client, signing with the secrets broker's short-lived credentials (the provider names an `aws` credential, which only the broker opens) or the instance role
//   subscription                                        the provider client through the subscription proxy, with the accounts given to the
//                                                       service (`service:<id>` among an account's holders, `service-subscription.mjs`)
//   any other kind (vertex)                             refused with the reason: a service has no way to call it
//
// `translate` never throws and answers the original text on any failure (a service with no model, a
// plan with no account given to it, a provider that answers an error), a missing language or an empty text, and says why once per reason on
// stderr; `complete` throws, a `ServiceUnavailableError` (`code: "service_unavailable"` or a more specific one) when the service cannot be
// called at all, so a caller can tell "skip" from "retry".
import { homedir } from "node:os";
import { bedrockCredentialsDir } from "../secrets/bedrock-credentials.mjs";
import { credentialReader } from "../secrets/credential-reader.mjs";
import { isAlreadyIn, primaryLocale, translationSystemPrompt, usableTranslation, TRANSLATE_TIMEOUT_MS } from "../render/translation.mjs";
import { SERVICE_IDS, credentialOf, providerOfRef, serviceModelRef, splitModelRef } from "./model-providers.mjs";
import { ProviderCallError, createProviderClient, isClientKind } from "./provider-client.mjs";
import { ServiceUnavailableError, createServiceSubscription } from "./service-subscription.mjs";

// The lowest output ceiling of the models these kinds commonly serve (gpt-4o-mini: 16,384), not a length picked for the text: the
// ceiling of a model is not known here, and another provider answers 400 to a ceiling its model does not have, and the
// original text would then be posted in place of every translation. 16K tokens is a report of about 50,000 characters; a translation
// the ceiling cuts is discarded for the original, as everywhere else.
export const TRANSLATE_MAX_OUTPUT_TOKENS = 16_000;

/** The one tool a translation is returned through, forced by `toolChoice`: the translated text is its argument, never free prose. */
export const TRANSLATION_TOOL = Object.freeze({
  name: "deliver_translation",
  description: "Return the text translated into the target language, with the same meaning, structure and Markdown. If it is already in that language, return it unchanged.",
  input_schema: { type: "object", properties: { text: { type: "string", description: "The translated text, nothing else." } }, required: ["text"] },
});

/** `{ provider, modelId }` for a model named by reference; `null` when no provider of the tenant lists it. */
export function resolveModel(tenant, model) {
  const ref = splitModelRef(model);
  const provider = ref && providerOfRef(tenant, model);
  return provider && provider.models.some((m) => m.id === ref.modelId) ? { provider, modelId: ref.modelId } : null;
}

/** The provider client for a registry provider, its credential read through `readCredential` at each call; `subscription` is a plan's way in (`createServiceSubscription`). */
export function providerClientFor(provider, { readCredential, fetchImpl, subscription, aws }) {
  return createProviderClient({ provider: { ...provider, credential: credentialOf(provider) }, readCredential, fetchImpl, subscription, aws });
}

/**
 * `{ client, modelId }` for the model service `serviceId` is set to, or throws a `ServiceUnavailableError` saying what to change.
 */
function targetOf(tenant, serviceId, { readCredential, fetchImpl, subscriptionFor, aws }) {
  if (!SERVICE_IDS.includes(serviceId)) throw new ServiceUnavailableError(`"${serviceId}" is not an internal service (${SERVICE_IDS.join(", ")})`, "unknown_service");
  const ref = serviceModelRef(tenant, serviceId);
  if (!ref) throw new ServiceUnavailableError(`the "${serviceId}" service has no model: set models.services.${serviceId}.model (Settings, Models and accounts)`, "no_model");
  const target = resolveModel(tenant, ref);
  if (!target) throw new ServiceUnavailableError(`the "${serviceId}" service's model "${ref}" names no model of a provider this tenant declares`, "no_model");
  const { provider, modelId } = target;
  if (!isClientKind(provider.kind)) {
    throw new ServiceUnavailableError(`the "${serviceId}" service's model "${ref}" is on provider "${provider.id}" (${provider.kind}), which a service cannot call: choose a model on a plan or an API key`, "unreachable_kind");
  }
  return { client: providerClientFor(provider, { readCredential, fetchImpl, aws: { dir: bedrockCredentialsDir(process.env.HOME ?? homedir(), tenant.id), ...aws }, subscription: provider.kind === "subscription" ? subscriptionFor(serviceId) : undefined }), modelId };
}

/**
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {object} deps
 * @param {(name: string) => string} deps.readCredential - the value of the tenant's credential `name`.
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {{ dir?: string, now?: () => number, cache?: Map<string, object>, imdsUrl?: string }} [deps.aws] - a bedrock provider's credentials (`createProviderClient`): the default reads the broker's directory under the services' home (`HOME`) and the process's own cache.
 * @param {(serviceId: string) => { url: string, apiKey: () => string, prefixes: (plan: string) => Promise<string[]> }} [deps.subscriptionFor] - a plan's way in for the named service; the default reads the proxy's keys and the identity key from the box.
 * @param {string} [deps.label]
 * @returns {{ translate: (args?: { text?: string, targetLocale?: string }) => Promise<{ text: string }>, complete: (args?: object) => Promise<object> }}
 */
export function createModelGateway(tenant, { readCredential, fetchImpl, aws, subscriptionFor = (serviceId) => createServiceSubscription({ tenant, serviceId, fetch: fetchImpl }), label = "model-gateway" }) {
  const deps = { readCredential, fetchImpl, subscriptionFor, aws };
  const warned = new Set();
  const warnOnce = (message) => {
    if (warned.has(message)) return;
    warned.add(message);
    console.error(`[${label}] translate: not translating, ${message}`);
  };

  async function translate(args = {}) {
    const original = String(args.text ?? "");
    if (!original.trim()) return { text: original };
    const tag = primaryLocale(args.targetLocale);
    if (!tag || tag === "en" || isAlreadyIn(tag, original)) return { text: original };
    try {
      const target = targetOf(tenant, "translation", deps);
      const out = await target.client.call({
        model: target.modelId,
        system: translationSystemPrompt(tag),
        messages: [{ role: "user", content: original }],
        tools: [TRANSLATION_TOOL],
        toolChoice: TRANSLATION_TOOL.name,
        maxTokens: TRANSLATE_MAX_OUTPUT_TOKENS,
        timeoutMs: TRANSLATE_TIMEOUT_MS,
      });
      // A reply that ended at the output ceiling is a cut translation; the original is the complete text.
      if (out.stopReason === "max_tokens") return { text: original };
      // Only the forced call's argument is a translation. Prose is the model answering the text as a chat turn (a plan's proxy can put
      // its own system prompt first), which must never replace a report, so anything else keeps the original.
      const call = out.content.find((block) => block.type === "tool_use" && block.name === TRANSLATION_TOOL.name);
      const translated = typeof call?.input?.text === "string" ? call.input.text.trim() : "";
      return { text: usableTranslation(original, translated) ? translated : original };
    } catch (err) {
      // A network failure or a timeout is expected and silent by contract. A service with no model or no account, a missing key, a refused
      // key or a model the provider does not know is not: every report would quietly stay in English, so say so (once per reason) where the
      // service's log shows it.
      if (err instanceof ServiceUnavailableError || !(err instanceof ProviderCallError) || [400, 401, 403, 404].includes(err.status)) warnOnce(err?.message ?? String(err));
      return { text: original };
    }
  }

  async function complete(args = {}) {
    if (!Array.isArray(args.messages) || args.messages.length === 0) throw new Error("complete: service and a non-empty messages array are required");
    const target = targetOf(tenant, args.service, deps);
    return target.client.call({
      model: target.modelId,
      system: args.system,
      messages: args.messages,
      tools: args.tools,
      maxTokens: args.maxTokens,
      timeoutMs: args.timeoutMs,
    });
  }

  return { translate, complete };
}

const gateways = new WeakMap();

/** The model gateway of one tenant object, built once, with the tenant's credentials read from the credentials directory at each call. */
export function modelGatewayFor(tenant) {
  let built = gateways.get(tenant);
  if (!built) {
    built = createModelGateway(tenant, { readCredential: credentialReader(tenant) });
    gateways.set(tenant, built);
  }
  return built;
}
