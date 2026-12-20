// The memory model as the cleanup calls it. It is the model the tenant chose for memory in Settings (`models.routing.memoryAgent`),
// the one Hindsight extracts with, reached the way a service reaches its model (`provider-gateway.mjs`): a provider's API with the provider's
// key, or a plan through the subscription proxy with the accounts given to the memory role (`service:memory`). A model on a provider kind this client has no adapter for
// (vertex) is not reachable from here, so the consolidation step is skipped with that reason. A Bedrock model is called the way any service calls one: signed with the short-lived
// credentials the secrets broker keeps for the provider, or the host's instance role (`aws-credentials.mjs`), so the gate never opens the long key.
import { homedir } from "node:os";
import { credentialOf } from "../../providers/model-providers.mjs";
import { bedrockCredentialsDir } from "../../secrets/bedrock-credentials.mjs";
import { isClientKind } from "../../providers/provider-client.mjs";
import { providerClientFor, resolveModel } from "../../providers/provider-gateway.mjs";

/**
 * `{ call }`, a function that sends one request to the memory model (its model id set here), or `{ reason }` when the cleanup cannot call it.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @param {object} deps
 * @param {(name: string) => string} deps.readCredential - the value of a credential of the tenant (a provider's key).
 * @param {{ url: string, apiKey: () => string, prefixes: (plan: string) => Promise<string[]> } | null} [deps.subscription] - the memory role's way into the proxy, for a model on a plan.
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {{ dir?: string, now?: () => number, cache?: Map<string, object>, imdsUrl?: string }} [deps.aws] - a bedrock provider's credentials (`createProviderClient`): the default reads the broker's directory under the services' home.
 */
export function memoryModel(tenant, { readCredential, subscription = null, fetchImpl, aws }) {
  const ref = tenant.models?.routing?.memoryAgent;
  if (!ref) return { reason: "no memory model is set (Settings, Models and accounts)" };
  const target = resolveModel(tenant, ref);
  if (!target) return { reason: `the memory model "${ref}" names no model of a provider this tenant declares` };
  const { provider, modelId } = target;
  if (!isClientKind(provider.kind)) return { reason: `the memory model "${ref}" is on a ${provider.kind} provider, which the cleanup cannot call` };
  if (provider.kind === "subscription" && !subscription) return { reason: `the memory model "${ref}" is on a plan and no account of the memory role is reachable from here` };
  if (provider.kind !== "subscription" && provider.kind !== "bedrock") {
    // The compose install gives the gate only a plan's keys (the relay's); a provider's API key reaches it only where the gate reads the whole credential root (a devbox).
    try {
      if (!readCredential(credentialOf(provider))) throw new Error("empty");
    } catch {
      return { reason: `the memory model "${ref}" is on an API key the memory gate is not given` };
    }
  }
  const client = providerClientFor(provider, { readCredential, fetchImpl, subscription: provider.kind === "subscription" ? subscription : undefined, aws: { dir: bedrockCredentialsDir(process.env.HOME ?? homedir(), tenant.id), ...aws } });
  return { call: (request) => client.call({ ...request, model: modelId }) };
}
