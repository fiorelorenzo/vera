// What a change to `models` (providers, their model lists, the defaults, the internal services' models) and to the models a role may
// pick would do to a running installation, judged on the raw documents before and after, with every reason in words. Pure but for the
// address check, which the caller passes in (`changes.mjs`'s `checkConnectorUrl`: one address policy for connectors, the page reader and
// here). Nothing here writes anything; `prepareChange` throws what it returns.
//
//   policy      what the head may not do at all (403): name a credential that is not a provider's,
//               send a key to an address that is not a public https address, or take a stored key to another host unseen
//   integrity   what would leave the installation unable to start or to answer (422): a voice, a routing entry, an internal service's model or
//               a role's list still using a provider or a model the change removes, a kind whose required field is missing
//   needsCredentials  true when the change adds a provider or moves where a key goes: it then takes `credentials.write` as well
import { KIND_SPEC, SERVICE_IDS, credentialOf, splitModelRef } from "../../providers/model-providers.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hostOf = (url) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return String(url).toLowerCase();
  }
};

const SERVICE_WHO = { skills: "the learner model", research: "the research model", titles: "the title model", quickPrompts: "the quick-prompts model", summaries: "the summary model", writing: "the writing model", secondRead: "the second-read model", agentDraft: "the agent-draft model", initiative: "the initiative model" };
const providersOf = (doc) => (Array.isArray(doc?.models?.providers) ? doc.models.providers.filter(isObject) : []);
const nameOf = (provider) => (typeof provider.label === "string" && provider.label !== "" ? provider.label : String(provider.id));

/** Every place the configuration names a model: `{ at, who, ref }` with `at` the path and `who` the words for the holder. */
function modelHolders(doc) {
  const out = [];
  const add = (at, who, ref) => {
    if (typeof ref === "string") out.push({ at, who, ref });
  };
  add("models.routing.chat", "the chat model", doc?.models?.routing?.chat);
  add("models.routing.memoryAgent", "the memory model", doc?.models?.routing?.memoryAgent);
  add("models.routing.browserAgent", "the browser work model", doc?.models?.routing?.browserAgent);
  add("models.routing.readingAgent", "the reading model", doc?.models?.routing?.readingAgent);
  add("models.routing.desktopAgent", "the desktop work model", doc?.models?.routing?.desktopAgent);
  add("models.routing.schedules", "the scheduled chats model", doc?.models?.routing?.schedules);
  for (const id of SERVICE_IDS) add(`models.services.${id}.model`, SERVICE_WHO[id], doc?.models?.services?.[id]?.model);
  for (const [index, voice] of (Array.isArray(doc?.voices) ? doc.voices : []).entries()) add(`voices[${index}].model`, `the agent "${voice?.label ?? voice?.id}"`, voice?.model);
  for (const [index, role] of (Array.isArray(doc?.roles) ? doc.roles : []).entries()) for (const [at, ref] of (Array.isArray(role?.models) ? role.models : []).entries()) add(`roles[${index}].models[${at}]`, `the role "${role?.name}"`, ref);
  for (const [at, ref] of (Array.isArray(doc?.access?.member?.models) ? doc.access.member.models : []).entries()) add(`access.member.models[${at}]`, "the member role", ref);
  return out;
}

/** The provider a reference names in `doc` and whether that provider lists the model. */
function resolveRef(doc, ref) {
  const parts = splitModelRef(ref);
  if (!parts) return { provider: undefined, listed: false };
  const provider = providersOf(doc).find((entry) => entry.id === parts.providerId);
  const listed = Array.isArray(provider?.models) && provider.models.some((model) => model?.id === parts.modelId);
  return { provider, listed, parts };
}

/**
 * @param {{ before: object, after: object, managed: Set<string>, newRef: RegExp, checkUrl: (url: string) => Promise<string|null>, replaced?: Set<string> }} input
 *   `before` and `after` are the parsed YAML documents; `managed` the credential names that belong to the installation; `replaced` the
 *   credentials whose value this change sets or removes.
 * @returns {Promise<{ policy: Array<{path: string, message: string}>, integrity: Array<{path: string, message: string}>, needsCredentials: boolean }>}
 */
export async function modelProblems({ before, after, managed, newRef, checkUrl, replaced = new Set() }) {
  const policy = [];
  const integrity = [];
  let needsCredentials = false;
  const was = new Map(providersOf(before).map((provider) => [provider.id, provider]));
  const now = providersOf(after);
  const next = new Set(now.map((provider) => provider.id));

  const providerAt = (provider) => `models.providers[${now.indexOf(provider)}]`;
  const usedRefs = (except) => {
    const used = new Set();
    for (const server of Array.isArray(after.servers) ? after.servers : []) for (const ref of [server?.auth?.ref, server?.auth?.clientIdRef, server?.auth?.clientSecretRef, ...Object.values(server?.transport?.env ?? {})]) if (ref) used.add(ref);
    for (const sender of after.inbox?.senders ?? []) if (sender?.tokenRef) used.add(sender.tokenRef);
    for (const other of now) if (other !== except) {
      const ref = KIND_SPEC[other.kind] ? credentialOf(other) : null;
      if (ref) used.add(ref);
    }
    return used;
  };

  for (const provider of now) {
    const prior = was.get(provider.id);
    const spec = KIND_SPEC[provider.kind];
    if (!spec) continue; // an unknown kind is the schema's to name
    const name = nameOf(provider);
    const at = providerAt(provider);
    const ref = credentialOf(provider);
    const kindChanged = prior !== undefined && prior.kind !== provider.kind;

    // What each kind needs, in words (the schema says the same in its own).
    if (spec.baseURL === "required" && !provider.baseURL) integrity.push({ path: `${at}.baseURL`, message: `"${name}" needs an address: the web address of the service (for example https://api.example.com/v1)` });
    if (spec.region === "required" && !provider.region) integrity.push({ path: `${at}.region`, message: `"${name}" needs a region` });
    if (spec.needsCredential && !provider.credential) integrity.push({ path: `${at}.credential`, message: `"${name}" needs a key: type it in the same change` });
    if (spec.needsService && !provider.service) integrity.push({ path: `${at}.service`, message: `"${name}" needs to say which plan it spends: Claude or ChatGPT` });
    if (provider.kind === "subscription" && after.features?.subscriptionProxy !== true) integrity.push({ path: "features.subscriptionProxy", message: `"${name}" spends each person's own plan through the subscription proxy: turn the proxy on in Features in the same change` });
    if (!Array.isArray(provider.models) || provider.models.length === 0) integrity.push({ path: `${at}.models`, message: `"${name}" needs at least one model` });

    const changedWhere = prior === undefined || kindChanged || prior.baseURL !== provider.baseURL || credentialOf(prior) !== ref;
    if (changedWhere) needsCredentials = true;

    // A key goes only where the person pointed it: a public https address (the policy of connectors and of the page reader). A
    // subscription takes no address at all (its endpoint is the installation's own proxy, rendered from an install setting).
    if (provider.baseURL && (prior === undefined || kindChanged || prior.baseURL !== provider.baseURL)) {
      const why = await checkUrl(provider.baseURL);
      if (why) policy.push({ path: `${at}.baseURL`, message: `"${name}": ${why}` });
    }
    // Re-pointing a provider keeps the key it has, which would then be sent to the new host: same host, or the key replaced in the same change.
    if (prior?.baseURL && provider.baseURL && hostOf(prior.baseURL) !== hostOf(provider.baseURL) && ref && credentialOf(prior) === ref && !replaced.has(ref)) {
      policy.push({ path: `${at}.baseURL`, message: `"${name}": its address moves to ${hostOf(provider.baseURL)}, and it would take its stored key there; type the key again in the same change (or keep the same host)` });
    }
    // The credential a provider names is a key made for providers: a new one is `CONN_...`, or the kind's usual name; never one the
    // installation uses, or another provider's or connector's (it would be sent to this provider's host).
    if (ref && (prior === undefined || credentialOf(prior) !== ref)) {
      if (managed.has(ref)) policy.push({ path: `${at}.credential`, message: `"${name}": the credential ${ref} belongs to the installation and cannot be given to a provider` });
      else if (usedRefs(provider).has(ref)) policy.push({ path: `${at}.credential`, message: `"${name}": the credential ${ref} is already used by another provider or connector; a provider has a key of its own` });
      else if (!newRef.test(ref) && ref !== spec.credential) policy.push({ path: `${at}.credential`, message: `"${name}": a provider's key is a credential created for it, named CONN_ followed by capitals, digits or _ (not ${ref})` });
    }
  }

  // What still uses a provider or a model this change takes away.
  for (const holder of modelHolders(after)) {
    const wasAt = resolveRef(before, holder.ref);
    if (!(wasAt.provider && wasAt.listed)) continue; // it never resolved: the schema names what is wrong with it
    const nowAt = resolveRef(after, holder.ref);
    if (nowAt.provider && nowAt.listed) continue;
    const message = !nowAt.provider
      ? `${holder.who} still uses ${holder.ref}, but the provider "${nameOf(wasAt.provider)}" is removed by this change: choose another model for it first, or keep the provider`
      : `${holder.who} still uses ${holder.ref}, but "${nameOf(nowAt.provider)}" no longer lists that model: choose another model for it first, or keep the model`;
    integrity.push({ path: holder.at, message });
  }
  return { policy, integrity, needsCredentials };
}
