// The provider registry as a host service reaches it: which provider and model a reference names, and the client for one
// (`provider-client.mjs`), with its credential read at each call. Which model a job runs on, and whose account pays, is not decided here:
// `person-jobs.mjs` for a job done for one person, the memory role's own wiring for memory (`services/memory-gate`).
import { credentialOf, providerOfRef, splitModelRef } from "./model-providers.mjs";
import { createProviderClient } from "./provider-client.mjs";

/** `{ provider, modelId }` for a model named by reference; `null` when no provider of the tenant lists it. */
export function resolveModel(tenant, model) {
  const ref = splitModelRef(model);
  const provider = ref && providerOfRef(tenant, model);
  return provider && provider.models.some((m) => m.id === ref.modelId) ? { provider, modelId: ref.modelId } : null;
}

/** The provider client for a registry provider, its credential read through `readCredential` at each call; `subscription` is a plan's way in. */
export function providerClientFor(provider, { readCredential, fetchImpl, subscription, aws }) {
  return createProviderClient({ provider: { ...provider, credential: credentialOf(provider) }, readCredential, fetchImpl, subscription, aws });
}
