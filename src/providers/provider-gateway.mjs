// The model calls of the internal services (`complete`) through the provider registry.
//
// A service's model is the one `models.services.<id>.model` names (a `<provider id>/<model id>` reference, the loader's default where the file
// names none), and the call goes where THAT MODEL sits, as the tenant's registry says (`models.providers[]`):
//
//   complete   the model of the service the caller names in `service` (the skills learner: `skills`).
//
//   provider kind                                       how the call is made
//   anthropic, openai, google, openai-compatible        the provider client, with the provider's key
//   bedrock                                             the provider client, signing with the secrets broker's short-lived credentials (the provider names an `aws` credential, which only the broker opens) or the instance role
//   subscription                                        the provider client through the subscription proxy, with the accounts given to the
//                                                       service (`service:<id>` among an account's holders, `service-subscription.mjs`)
//   any other kind (vertex)                             refused with the reason: a service has no way to call it
//
// `complete` throws, a `ServiceUnavailableError` (`code: "service_unavailable"` or a more specific one) when the service cannot be
// called at all, so a caller can tell "skip" from "retry".
import { homedir } from "node:os";
import { bedrockCredentialsDir } from "../secrets/bedrock-credentials.mjs";
import { credentialReader } from "../secrets/credential-reader.mjs";
import { SERVICE_IDS, credentialOf, providerOfRef, serviceModelRef, splitModelRef } from "./model-providers.mjs";
import { createProviderClient, isClientKind } from "./provider-client.mjs";
import { ServiceUnavailableError, createServiceSubscription } from "./service-subscription.mjs";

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
 * @returns {{ complete: (args?: object) => Promise<object> }}
 */
export function createModelGateway(tenant, { readCredential, fetchImpl, aws, subscriptionFor = (serviceId) => createServiceSubscription({ tenant, serviceId, fetch: fetchImpl }) }) {
  const deps = { readCredential, fetchImpl, subscriptionFor, aws };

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

  return { complete };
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
