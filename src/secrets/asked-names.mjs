// What a service asks the secrets broker for each time it uses it (`asked-reader.mjs`, `services/secrets-broker/asked.mjs`) instead of holding a copy of its file.
// The names are among those the render would give that service (`SERVICE_CREDENTIALS`, `install/service-spec.mjs`, which builds them from here). The broker runs
// with the Settings area, so a tenant without it keeps the copies.
import { credentialOf } from "../providers/model-providers.mjs";

/** The credential of every provider a job done for one person may run on. A bedrock one's is an AWS key, which only the broker opens and nobody is given. */
export const providerRefs = (tenant) => tenant.models.providers.filter((provider) => provider.kind !== "bedrock" && credentialOf(provider)).map((provider) => credentialOf(provider));

export const ASKING_SERVICES = {
  websearch: providerRefs,
  skills: providerRefs,
  projects: providerRefs,
};

export const askedRefs = (service, tenant) => (tenant.features.settings ? [...new Set(ASKING_SERVICES[service]?.(tenant) ?? [])] : []);
