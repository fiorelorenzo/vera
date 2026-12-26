// Where a voice's pictures can be made: the installation's own providers, in the order the picture providers spike recommends
// (`docs/develop/decisions.md`, "Pictures"): the person's ChatGPT plan first, then an OpenAI key, then an OpenAI-compatible endpoint (an Azure
// deployment), Vertex, a Gemini key. Under EU residency only the last kinds can exist at all (`residency.mjs`), and Vertex goes
// first. Pure: no I/O, no credential: a route names the environment variable that holds its key, never the key.

import { ALL_MODELS } from "./model-grants.mjs";
import { providerGrants } from "./model-access.mjs";
import { credentialOf } from "./model-providers.mjs";

/** The picture model a route asks for where its provider names no `pictureModel`. An OpenAI-compatible endpoint has no default. */
export const DEFAULT_PICTURE_MODELS = {
  subscription: "gpt-image-2",
  openai: "gpt-image-2",
  vertex: "gemini-3.1-flash-image",
  google: "gemini-3.1-flash-image",
};

/** The day the prices below were read from the providers' own pages (LOR-1508). */
export const PICTURE_PRICES_AS_OF = "2026-12-22";
/**
 * US dollars for one 1024x1024 picture, by quality. A wide or tall OpenAI picture has half as many pixels again and is counted
 * so. A model with no listed price (an Azure deployment's name) takes the OpenAI prices, and Settings says they are assumed.
 */
const PICTURE_PRICES = {
  "gpt-image-2": { low: 0.006, medium: 0.053, high: 0.211 },
  "gemini-3.1-flash-image": { low: 0.067, medium: 0.067, high: 0.067 },
  "gemini-2.5-flash-image": { low: 0.039, medium: 0.039, high: 0.039 },
};

const priceOf = (model) =>
  Object.hasOwn(PICTURE_PRICES, model) ? { listed: true, usd: PICTURE_PRICES[model] } : { listed: false, usd: PICTURE_PRICES["gpt-image-2"] };

const ORDER = ["subscription", "openai", "openai-compatible", "vertex", "google"];
const EU_ORDER = ["vertex", "openai-compatible"];

/** The kinds whose provider may carry a `pictureModel`. A Claude plan makes no pictures. */
export const takesPictureModel = (provider) => ORDER.includes(provider.kind) && (provider.kind !== "subscription" || provider.service === "codex");

/** The model a provider makes pictures with, or `undefined` when it makes none. */
function pictureModelOf(provider) {
  return takesPictureModel(provider) ? (provider.pictureModel ?? DEFAULT_PICTURE_MODELS[provider.kind]) : undefined;
}

/**
 * Who a provider's `grants` let spend its key on `model`, as `who`s (an email, `role:<name>`), the role model lists included;
 * `undefined` for a provider that declares none. A plan has no grants here: its people are given on each account.
 */
function grantedTo(tenant, provider, model) {
  if (provider.grants === undefined) return undefined;
  return providerGrants(tenant, provider)
    .filter((grant) => grant.models.includes(ALL_MODELS) || grant.models.includes(model))
    .map((grant) => grant.who);
}

function routeOf(tenant, provider) {
  const model = pictureModelOf(provider);
  if (model === undefined) return undefined;
  const grants = grantedTo(tenant, provider, model);
  const base = { kind: provider.kind, providerId: provider.id, label: provider.label, model, price: priceOf(model), ...(grants ? { grants } : {}) };
  if (provider.kind === "subscription") return { ...base, endpoint: provider.id };
  if (provider.kind === "openai") return { ...base, baseURL: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" };
  if (provider.kind === "openai-compatible") return { ...base, baseURL: provider.baseURL, keyEnv: credentialOf(provider) };
  if (provider.kind === "google") return { ...base, keyEnv: "GOOGLE_KEY" };
  return { ...base, location: tenant.models.residency === "eu" ? "eu" : "global" };
}

/** The routes of `tenant`, in the order the head tries them. */
export function pictureRoutes(tenant) {
  const order = tenant.models.residency === "eu" ? EU_ORDER : ORDER;
  return order.flatMap((kind) => tenant.models.providers.filter((provider) => provider.kind === kind).flatMap((provider) => routeOf(tenant, provider) ?? []));
}

/** What Settings shows of the routes: which provider, in what order, and the credential a key route spends. */
export const pictureRoutesView = (tenant) =>
  pictureRoutes(tenant).map(({ kind, providerId, label, model, price }) => {
    const provider = tenant.models.providers.find((each) => each.id === providerId);
    const credential = kind === "subscription" ? null : credentialOf(provider);
    return { kind, providerId, label, model, price, pricedOn: PICTURE_PRICES_AS_OF, ...(credential ? { credential } : {}) };
  });

/** Whether any voice of `tenant` is switched on to make pictures: without one the head is told no route at all. */
export const anyVoiceMakesPictures = (tenant) => tenant.voices.some((voice) => voice.pictures === true);
