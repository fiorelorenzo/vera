// The model calls of a job a host service does for ONE person (the skills learner, project notes, `web_search`, `web_research`, the work on their memory archive): on the
// model the resolver gives that person for the job, and on that person's own account or key. Whose data it is decides who pays.
//
// Who the person is comes from two places and never from a request's body or a model's output: the identity the head signed for the call
// (`identity`, forwarded as it came), or, for work nobody is waiting for, the owner of the record the job is about (`person`, a conversation's
// `user`), which the service signs with its own key, good for that and for nothing else (`identity.mjs`). Either way the Settings service is
// asked with the service's own bearer, which opens the model of this service's job and the accounts of the person named, and nothing else: it
// says which model (`/v1/accounts/model`), for a plan which of their accounts (`/v1/accounts/route`), and for a key provider whether they have
// their own key of it (`/v1/accounts/own-key`), asked again at every call. An installation with no Settings service gives nobody a plan account or
// a key of their own, so the model is resolved here from the key grants of the tenant file.
//
// A person account (`outside: true`, in a team and not in the installation) is paid by a key of their own or not at all: no plan, no key of the
// installation and no model of the tenant file's grants, and a missing key waits as `own_key_needed`.
//
// A job that cannot be paid for now is a `JobWaitingError` with a reason a person can act on, never a call on somebody else's account. Work
// nobody is waiting for (`background`) is also held while the plan is above `BACKGROUND_WINDOW_LIMIT` of a window.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { credentialRootFor } from "../render/render-env.mjs";
import { bedrockCredentialsDir } from "../secrets/bedrock-credentials.mjs";
import { credentialReader } from "../secrets/credential-reader.mjs";
import { IDENTITY_HEADER, signIdentity, verifyIdentity } from "../secrets/identity.mjs";
import { readServiceIdentityKey, readServiceSigner } from "../secrets/identity-service.mjs";
import { clientsDir, subscriptionProxyPort } from "../tenant/install.mjs";
import { DEFAULT_SETTINGS_PORT } from "../tenant/tenant.mjs";
import { isOwnVoice, lendingVoice } from "../tenant/own-voice.mjs";
import { tenantDir } from "../tenant/tenant-dir.mjs";
import { modelsHeld, splitChoiceRef } from "./model-access.mjs";
import { resolveModel } from "./model-jobs.mjs";
import { OWN_KEY_KINDS } from "./model-providers.mjs";
import { OWN_VENDORS } from "./own-vendors.mjs";
import { isClientKind, keyRefusalOf } from "./provider-client.mjs";
import { providerClientFor } from "./provider-gateway.mjs";
import { ServiceUnavailableError } from "./service-subscription.mjs";
import { readApiKey, subscriptionProxyUrl } from "./subscription-proxy.mjs";
import { BACKGROUND_WINDOW_LIMIT } from "./usage-windows.mjs";

/** A model question answers from the tenant file and the proxy's list; a background one also reads the windows, which the provider may take long to say. */
const ASK_TIMEOUT_MS = 30_000;
const PREFIX = /^[A-Za-z0-9_-]{1,64}$/;
const PLAN_NAME = { claude: "Claude", codex: "ChatGPT" };

/** Why a job waits, by reason code. */
const WAITING = {
  no_identity: "it does not name a signed-in person",
  no_model: "no account or key is given to the person it is for: an administrator gives one under Settings, Models and accounts",
  no_capable_model: "none of the models given to the person it is for can do this job: an administrator gives one that can under Settings, Models and accounts",
  account_unavailable: "the account that would pay is not working right now",
  proxy_unreachable: "the subscription proxy does not answer, so the person's plans cannot be read",
  settings_unavailable: "the Settings service did not answer, so what the person may use cannot be told",
  no_person: "the person whose archive it is has no account in the installation any more",
  head_unavailable: "the head did not answer, so whose archive it is cannot be told",
  window: `the plan that would pay is above ${BACKGROUND_WINDOW_LIMIT * 100}% of its window, which is kept for chats`,
  own_key_needed: "this needs an API key of the person's own: they add their key under Settings, Models and accounts",
  own_key_off: "the person's own API key of this provider is switched off: they remove it under Settings, Models and accounts, or an administrator gives the permission back",
  own_key_auth: "the provider refused the person's own API key: they add it again or remove it under Settings, Models and accounts",
  own_key_no_credit: "the person's own API key has no credit or quota left: they add credit with the provider, or remove the key",
};

const utcMinute = (iso) => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A job that cannot be done now: `reason` is a key of `WAITING`, `resetsAt` when a held window resets. Nothing was spent. */
export class JobWaitingError extends Error {
  constructor(reason, { resetsAt = null, detail = null } = {}) {
    super(detail ?? `${WAITING[reason] ?? WAITING.settings_unavailable}${resetsAt ? ` (it resets at ${utcMinute(resetsAt)})` : ""}`);
    this.name = "JobWaitingError";
    this.reason = reason;
    this.resetsAt = resetsAt;
  }
}

/** The accounts the person holds that are not working, named: `null` when the route lists none. */
function unusableSentence(plan, unavailable) {
  if (!Array.isArray(unavailable) || unavailable.length === 0) return null;
  const parts = unavailable.slice(0, 5).map((account) => `${String(account.label).slice(0, 120)} ${account.state === "expired" ? "has to be signed in again" : account.state === "disabled" ? "is switched off" : "is not working"}`);
  return `no ${PLAN_NAME[plan] ?? plan} account given to the person is usable right now (${parts.join("; ")})`;
}

/**
 * @param {object} deps
 * @param {() => import("../tenant/tenant.mjs").Tenant} deps.tenant - the loaded tenant, read at each job.
 * @param {"websearch" | "skills" | "projects" | "memory"} deps.aud - the service: the audience of the identities it sends, and the one Settings knows its bearer by.
 * @param {(tenant: object) => string} deps.bearer - the service's own key, which Settings accepts for this audience.
 * @param {{ record: (row: object) => Promise<void> }} deps.ledger - where each call is counted (`createJobLedger`).
 * @param {(tenant: object) => object} [deps.document] - the tenant file as written, without the loader's defaults (read only where there is no Settings service).
 * @param {(tenant: object) => (name: string) => string} [deps.readCredentialFor]
 * @param {typeof fetch} [deps.fetch]
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {(tenant: object) => object | null} [deps.verifier] - what a forwarded identity is checked with.
 * @param {(tenant: object) => object | null} [deps.signer] - this service's own key, for a job about a record; a service that only forwards has none.
 */
export function createPersonJobs({
  tenant: tenantNow,
  aud,
  bearer,
  ledger,
  document = () => parseYaml(readFileSync(join(tenantDir(), "tenant.yaml"), "utf8")),
  readCredentialFor = credentialReader,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  verifier = (tenant) => readServiceIdentityKey(tenant.id),
  signer = (tenant) => readServiceSigner(tenant.id, aud),
  vendors = OWN_VENDORS,
}) {
  /** The signed identity to send and who it names: the one the call came with, or one for the owner of the record. */
  function identityOf(tenant, { identity, person, audiences = aud }) {
    if (identity !== undefined) {
      const checked = verifyIdentity(identity, verifier(tenant), { aud: audiences });
      if (!checked.ok) throw new JobWaitingError("no_identity");
      return { header: identity, userId: checked.identity.userId, email: checked.identity.email, voice: checked.identity.voice, outside: checked.identity.outside === true };
    }
    // A person account is named by `address`, never by `email`: an address is what nothing of the installation's matches.
    const outside = person?.outside === true;
    const address = outside ? person.address : person?.email;
    const own = person?.userId && address ? signer(tenant) : null;
    if (!own) throw new JobWaitingError("no_identity");
    return { header: signIdentity({ uid: person.userId, email: address, aud, ...(outside && { outside }) }, own), userId: person.userId, email: person.email, outside };
  }

  async function ask(tenant, header, path, query) {
    const url = new URL(`http://127.0.0.1:${tenant.settings?.port ?? DEFAULT_SETTINGS_PORT}${path}`);
    for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, value);
    try {
      const response = await fetchImpl(url.href, { headers: { accept: "application/json", authorization: `Bearer ${bearer(tenant)}`, [IDENTITY_HEADER]: header }, redirect: "error", signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
      if (response.ok) return await response.json();
    } catch {
      // A service that does not answer and one that answers an error are the same: nothing is known about what the person may spend.
    }
    throw new JobWaitingError("settings_unavailable");
  }

  /** `{ ref }` or `{ ref: null, reason, resetsAt? }`: what Settings answers, or, with no Settings service, the key models the tenant file grants. */
  async function modelOf(tenant, who, { job, own, chat, background }) {
    if (tenant.features.settings) return ask(tenant, who.header, "/v1/accounts/model", { job, own, chat, background: background ? "1" : "" });
    const held = modelsHeld(tenant, who.email, { job, own });
    return resolveModel(document(tenant), job, { held, chat: chat ?? own }) ?? { ref: null, reason: "no_capable_model" };
  }

  /** The person's accounts of the plan `service` for `model`, in the order to try them: `[{ id, prefix }]`. */
  async function accountsOf(tenant, who, { service, model, account, background }) {
    const answer = await ask(tenant, who.header, "/v1/accounts/route", { service, model, account, background: background ? "1" : "" });
    const accounts = (Array.isArray(answer?.accounts) ? answer.accounts : []).filter((entry) => typeof entry?.prefix === "string" && PREFIX.test(entry.prefix));
    if (accounts.length > 0) return accounts;
    if (answer?.waiting) throw new JobWaitingError("window", { resetsAt: answer.waiting.resetsAt });
    throw new JobWaitingError("account_unavailable", { detail: unusableSentence(service, answer?.unavailable) });
  }

  /** The person's own key of `provider`, or null where they have none. One that may not be spent is a wait: nothing else is spent in its place. */
  async function ownKeyOf(tenant, who, provider) {
    if (!tenant.features.settings || !OWN_KEY_KINDS.includes(provider.kind)) return null;
    const answer = await ask(tenant, who.header, "/v1/accounts/own-key", { provider: provider.id });
    if (answer?.own === false) return null;
    if (answer?.own === true && answer.off !== true && typeof answer.key === "string" && answer.key !== "") return answer.key;
    throw new JobWaitingError(answer?.own === true ? "own_key_off" : "settings_unavailable");
  }

  /**
   * What `job` runs on for one person: the model and, on a plan, the accounts, settled once. `subscription` is how the proxy is reached on those
   * accounts (undefined on a key). `ownKey` is there where the person pays with their own key, and reads it again at each call. For a caller that
   * sends the call itself (the memory relay); `open` sends it with the provider client.
   *
   * @param {object} request
   * @param {"skills" | "research" | "memory"} request.job
   * @param {string} [request.identity] - the identity header of a chat tool's call, as the head signed it.
   * @param {string[]} [request.audiences] - whom the head may have signed it for, when not for this service: a service that forwarded it here.
   * @param {{ userId: string, email: string } | { userId: string, address: string, outside: true } | null} [request.person] - the owner of the record a background job is about.
   * @param {string} [request.voice] - the voice of the conversation or library the job is about; a forwarded identity may name it itself.
   * @param {string} [request.chat] - the model the conversation runs on, when it was picked for it.
   * @param {boolean} [request.background] - nobody is waiting: held while the plan is nearly used up.
   */
  async function settle({ job, identity, audiences, person, voice, chat, background = false }) {
    const tenant = tenantNow();
    const who = identityOf(tenant, { identity, audiences, person });
    if (who.outside) return settleOutsider(tenant, who);
    /* What is priced or granted per voice is asked, for an agent of the person's own, as the voice that lends it its model. */
    const speaking = voice ?? who.voice;
    const own = (isOwnVoice(speaking) ? lendingVoice(tenant) : tenant.voices.find((entry) => entry.id === speaking))?.model;
    const answer = await modelOf(tenant, who, { job, own, chat, background });
    if (!answer?.ref) throw new JobWaitingError(answer?.reason ?? "settings_unavailable", { resetsAt: answer?.resetsAt });
    const { providerId, modelId, accountId } = splitChoiceRef(answer.ref) ?? {};
    const provider = tenant.models.providers.find((entry) => entry.id === providerId);
    if (!provider || !isClientKind(provider.kind)) throw new JobWaitingError("no_capable_model");
    const held = await ownKeyOf(tenant, who, provider);
    let subscription;
    let accounts = [];
    if (provider.kind === "subscription") {
      accounts = await accountsOf(tenant, who, { service: provider.service, model: modelId, account: accountId, background });
      subscription = {
        url: subscriptionProxyUrl(subscriptionProxyPort(env)),
        apiKey() {
          const key = readApiKey(credentialRootFor(tenant, clientsDir(env)));
          if (!key) throw new ServiceUnavailableError(`the ${aud} service cannot reach the subscription proxy: its client key is not set up for this service`, "proxy_not_configured");
          return key;
        },
        prefixes: async () => accounts.map((entry) => entry.prefix),
      };
    }
    let ownKey;
    if (held !== null) {
      // Removed or switched off since: the job waits, it does not go on on the installation's key.
      ownKey = async () => {
        const key = await ownKeyOf(tenant, who, provider);
        if (key === null) throw new JobWaitingError("own_key_off");
        return key;
      };
    }
    return { tenant, userId: who.userId, provider, modelId, accounts, subscription, ownKey };
  }

  /**
   * What a person account's job runs on: the smallest model (the last of the list) of the first of the product's vendors they keep a key of.
   * Nothing of the installation's is asked for them, and with no key the job waits.
   */
  async function settleOutsider(tenant, who) {
    // With no Settings service there is no key of a person's own.
    for (const vendor of tenant.features.settings ? vendors : []) {
      const provider = { ...vendor, credential: "key" };
      if ((await ownKeyOf(tenant, who, provider)) === null) continue;
      const ownKey = async () => {
        const key = await ownKeyOf(tenant, who, provider);
        if (key === null) throw new JobWaitingError("own_key_needed");
        return key;
      };
      return { tenant, userId: who.userId, provider, modelId: provider.models.at(-1).id, accounts: [], subscription: undefined, ownKey };
    }
    throw new JobWaitingError("own_key_needed");
  }

  /**
   * The session of `job` for one person: `{ userId, modelId, provider, call(request) }`, where `call` is the provider client's with the model
   * set, writes the call's row in the ledger under that person, with the account that paid, and adds that row's cost (`costUsd`, null where the
   * head could not say). The model and the accounts are settled here,
   * once, so a long run stays on them. Throws `JobWaitingError`.
   *
   * @param {Parameters<typeof settle>[0] & { projectId?: string, bookAs?: string }} request - `projectId`: the project the rows are of; `bookAs`: the job they say, where the call is made for another one (a round's search).
   */
  async function open({ projectId, ...request }) {
    const { tenant, userId, provider, modelId, accounts, subscription, ownKey } = await settle(request);
    const clientWith = (readCredential) => providerClientFor(provider, { readCredential, fetchImpl, subscription, aws: { dir: bedrockCredentialsDir(env.HOME ?? homedir(), tenant.id) } });
    const client = ownKey ? null : clientWith(readCredentialFor(tenant));
    async function call(payload) {
      const key = ownKey ? await ownKey() : null;
      let out;
      try {
        out = await (client ?? clientWith(() => key)).call({ ...payload, model: modelId });
      } catch (error) {
        // Their own key refused: said as that, without the provider's words, and nothing else is tried.
        const refusal = key === null ? null : keyRefusalOf(error);
        if (refusal !== null) throw new JobWaitingError(`own_key_${refusal}`);
        throw error;
      }
      const accountId = accounts.find((entry) => entry.prefix === out.accountPrefix)?.id;
      const costUsd = await ledger.record({ job: request.bookAs ?? request.job, userId, projectId, providerId: provider.id, providerKind: provider.kind, model: modelId, accountId, ...(key === null ? {} : { ownKey: true }), usage: out.usage });
      return { ...out, costUsd: costUsd ?? null };
    }
    return { userId, modelId, provider, call };
  }

  return { open, settle };
}
