// Which models a person may use on which account or key: the one function that answers it for the Settings
// service (the per-turn route, the preview, the picker the head draws) and the one reading of a grant (`model-grants.mjs`) against the
// people of the tenant file. Pure: the accounts of the subscription proxy come in as plain data.
//
//   plan account   a Claude or ChatGPT subscription account held in the subscription proxy. Its grants are in its note. An administrator is
//                  no exception: an account is spent only by who it is given to.
//   API key        a `models.providers[]` entry of any kind but `subscription`. Its grants are `provider.grants`
//                  PLUS what the role model lists always said (`roles[].models`, `access.member.models`: a reference `<provider id>/<model id>`
//                  is a grant of that model on that provider to that role). An administrator may use every model of every key.
//   own key        a person's own key of such a provider (`own-keys.mjs`, `ownKeys`: the providers it is on): every model of it is theirs, and their
//                  key is what a call of theirs there spends.
import { roleOf, normalizeEmail, canUseVoice } from "../tenant/capabilities.mjs";
import { ALL_MODELS, normalizeGrants, roleNameOf, roleWho, whoKind } from "./model-grants.mjs";
import { modelJobs } from "./model-jobs.mjs";
import { libreChatProviderName, splitModelRef } from "./model-providers.mjs";

/** What a person may use of one account: `{ all, ids }`, or `null` when none of its grants is theirs. */
const spec = (all, ids) => ({ all, ids });

/** Whether the grant `who` is `email`'s: their own address, or the role they hold (a role's `who` is its name, `member` for everyone in no declared role). */
export function grantApplies(tenant, email, who) {
  const address = normalizeEmail(email);
  switch (whoKind(who)) {
    case "person":
      return address !== "" && address === who;
    case "role":
      return address !== "" && roleOf(tenant, address).name === roleNameOf(who);
    default:
      return false;
  }
}

/**
 * What `email` may use under `grants`: the union of the models of every grant that is theirs, as `{ all, ids }`; `null` when no grant is.
 * @param {object} tenant
 * @param {string} email
 * @param {Array<{ who: string, models: string[] }>} grants
 */
export function modelsGranted(tenant, email, grants) {
  let all = false;
  const ids = new Set();
  let any = false;
  for (const grant of grants) {
    if (!grantApplies(tenant, email, grant.who)) continue;
    any = true;
    if (grant.models.includes(ALL_MODELS)) all = true;
    else for (const id of grant.models) ids.add(id);
  }
  return any ? spec(all, ids) : null;
}

/**
 * Whether what a person may use (`modelsGranted`'s answer) includes `model`; with no model named (the question "can this person use this
 * account at all"), whether it includes anything. A model the provider does not list can only be reached by a grant to every model.
 */
export const allowsModel = (granted, model) => granted !== null && (granted.all || model === undefined || model === null || granted.ids.has(model));

/**
 * The grants of an API key (a provider that is not a `subscription` one): its own `grants`, and the role model lists that name its models
 * (`roles[].models` `<provider id>/<model id>`, a `*` for every model), each as a grant to that role. The built-in member role is `role:member`.
 */
export function providerGrants(tenant, provider) {
  const own = Array.isArray(provider.grants) ? provider.grants : [];
  const fromRoles = [];
  const fromList = (who, refs) => {
    const ids = [];
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (ref === ALL_MODELS) {
        fromRoles.push({ who, models: [ALL_MODELS] });
        return;
      }
      const parts = splitModelRef(ref);
      if (parts?.providerId === provider.id) ids.push(parts.modelId);
    }
    if (ids.length > 0) fromRoles.push({ who, models: ids });
  };
  for (const role of tenant?.roles ?? []) if (role.admin !== true) fromList(roleWho(role.name), role.models);
  fromList(roleWho("member"), tenant?.access?.member?.models);
  return normalizeGrants([...own, ...fromRoles]);
}

/** What `email` may use of an API key: everything for an administrator or on their own key, else what its grants say. */
export function keyModelsFor(tenant, email, provider, ownKeys) {
  if (ownKeys?.has(provider.id) || roleOf(tenant, email).kind === "admin") return spec(true, new Set());
  return modelsGranted(tenant, email, providerGrants(tenant, provider));
}

const isPlan = (provider) => provider.kind === "subscription";
const modelsOfProvider = (provider) => (Array.isArray(provider.models) ? provider.models : []);

/**
 * The model picker of `email`, one group per account, plan or key they may use:
 * `[{ id, providerId, accountId?, label, name, detail, kind, service?, endpoint, models: [{ id, label, ref, endpoint, alsoOn? }] }]`, in
 * provider order, a plan's accounts in the order given. A model is in a group when the grant says so; a group with none is left out.
 *
 *   plan group   `id` is `<provider id>#<account id>`, `label` is what the person reads (the administrator's name for the account, else its
 *                address), `name` that name or `null`, `detail` the plan's address; each model's `ref` is `<provider id>/<model id>#<account id>`,
 *                which makes the turn use THAT account. `alsoOn` names the person's other accounts that hold the same model, only where
 *                `autoSwitch[service]` is not false: a limit then moves the turn to one of them.
 *   key group    `id` is the provider's id, `label` its name, `detail` null; each model's `ref` is `<provider id>/<model id>`. `own: true` on the
 *                person's own key.
 *
 * @param {object} tenant
 * @param {string} email
 * @param {{ accounts?: Array<{ id: string, service: string, name: string|null, detail: string|null, grants: Array<{ who: string, models: string[] }> }>, autoSwitch?: Record<string, boolean>, ownKeys?: Set<string> }} [input]
 *   the plan accounts that work now (the proxy's, `state: ok`); their grants are read here against `email`. `ownKeys`: the providers the person's own key is on.
 */
export function modelChoicesFor(tenant, email, { accounts = [], autoSwitch = {}, ownKeys } = {}) {
  const groups = [];
  for (const provider of tenant?.models?.providers ?? []) {
    const endpoint = libreChatProviderName(provider);
    const common = { providerId: provider.id, kind: provider.kind, ...(provider.service ? { service: provider.service } : {}), endpoint };
    if (isPlan(provider)) {
      for (const account of accounts.filter((entry) => entry.service === provider.service)) {
        const granted = modelsGranted(tenant, email, account.grants);
        const models = modelsOfProvider(provider)
          .filter((model) => allowsModel(granted, model.id))
          .map((model) => ({ id: model.id, label: model.label, ref: `${provider.id}/${model.id}#${account.id}`, endpoint }));
        if (models.length === 0) continue;
        groups.push({ id: `${provider.id}#${account.id}`, ...common, accountId: account.id, label: account.name ?? account.detail ?? account.id, name: account.name, detail: account.detail, models });
      }
      continue;
    }
    const granted = keyModelsFor(tenant, email, provider, ownKeys);
    const models = modelsOfProvider(provider)
      .filter((model) => allowsModel(granted, model.id))
      .map((model) => ({ id: model.id, label: model.label, ref: `${provider.id}/${model.id}`, endpoint }));
    if (models.length > 0) groups.push({ id: provider.id, ...common, label: provider.label, name: null, detail: null, models, ...(ownKeys?.has(provider.id) ? { own: true } : {}) });
  }
  for (const group of groups) {
    if (group.accountId === undefined || autoSwitch[group.service] === false) continue;
    for (const model of group.models) {
      const others = groups.filter((other) => other !== group && other.providerId === group.providerId && other.accountId !== undefined && other.models.some((entry) => entry.id === model.id));
      if (others.length > 0) model.alsoOn = others.map((other) => other.label);
    }
  }
  return groups;
}

/**
 * Every model reference `email` may run a job on, what `resolveModel` picks from: each model of their picker (`modelChoicesFor`), with the
 * account's suffix and without, and the own model of ONE voice, which needs no grant when it is on an API key (on a plan it needs an account
 * like any other). The voice is the one the job belongs to (`job` is `voice:<id>`: its model, and the faster one of its delegated runs), else
 * the one of the conversation, named by the model it runs on (`own`, read only where a voice they may talk to has it). No other voice's model
 * is theirs: a job is never billed to a shared key on a voice it has nothing to do with. The model of a delegated run is theirs too where a
 * voice they may talk to hands work to it, whether or not they may talk to it themselves. A job the head runs on the installation's model
 * (`modelJobs`, `free`) has that model too, on the same terms, for a person who may talk to some voice. `tenant` is the loaded one, so a voice
 * or a job the file gives no model carries the one it runs on.
 * @param {object} tenant
 * @param {string} email
 * @param {{ accounts?: object[], job?: string, own?: string, ownKeys?: Set<string> }} [input]
 * @returns {Set<string>}
 */
export function modelsHeld(tenant, email, { accounts = [], job, own, ownKeys } = {}) {
  const held = new Set();
  for (const group of modelChoicesFor(tenant, email, { accounts, ownKeys })) {
    for (const model of group.models) held.add(model.ref).add(`${group.providerId}/${model.id}`);
  }
  const voiceId = typeof job === "string" && job.startsWith("voice:") ? job.slice("voice:".length) : null;
  const talked = (tenant?.voices ?? []).filter((voice) => canUseVoice(tenant, email, voice.id));
  const installed = voiceId === null && job !== undefined && talked.length > 0 ? modelJobs(tenant).find((each) => each.id === job && each.free)?.chosen : undefined;
  const handed = talked.some((voice) => voice.subagents?.childVoices?.includes(voiceId)) ? tenant.voices.find((voice) => voice.id === voiceId) : undefined;
  const free =
    voiceId === null
      ? [...(talked.some((voice) => voice.model === own) ? [own] : []), installed]
      : [...talked.filter((voice) => voice.id === voiceId).flatMap((voice) => [voice.model, voice.delegatedModel]), handed?.delegatedModel ?? handed?.model];
  const keys = new Set((tenant?.models?.providers ?? []).filter((provider) => !isPlan(provider)).map((provider) => provider.id));
  for (const ref of free) {
    if (keys.has(splitModelRef(ref)?.providerId)) held.add(ref);
  }
  return held;
}

/** `{ providerId, modelId, accountId }` of a stored model reference (`<provider id>/<model id>` or `<provider id>/<model id>#<account id>`), or `null`. */
export function splitChoiceRef(ref) {
  if (typeof ref !== "string") return null;
  const at = ref.indexOf("#");
  const base = at < 0 ? ref : ref.slice(0, at);
  const accountId = at < 0 ? null : ref.slice(at + 1);
  if (accountId === "") return null;
  const parts = splitModelRef(base);
  return parts ? { ...parts, accountId } : null;
}
