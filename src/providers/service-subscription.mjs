// What the memory role needs to spend a subscription plan (docs/servers/subscription-proxy.md, "The memory role holds an account"): the
// proxy's address, its client key and the prefixes of the accounts GIVEN TO THE SERVICE, the way the head asks the Settings service
// for the prefixes of the accounts given to a person.
//
// A service is a holder of an account like a person is: its `service:<id>` (`serviceHolder`) sits in the holders list of the account's
// note next to people's emails, set from the same Settings accounts flow. The service reads the proxy's own credential list with the
// management key (a file the render makes under the credential root and the service is given a copy of, as the budget guard is), keeps
// the accounts of the provider's plan that are signed in and name it as a holder, and computes each one's prefix (`accountPrefix`, HMAC
// under the installation's identity key) with no help from the head. Nothing a model or a request says names an account.
//
// No account given is a refusal with a reason (`ServiceUnavailableError`), never a fallback to another account or another provider.
import { createProxyClient, poolOfNote, readApiKey, readManagementKey, accountPrefix, subscriptionProxyUrl } from "./subscription-proxy.mjs";
import { serviceHolder } from "./model-providers.mjs";
import { credentialRootFor } from "../render/render-env.mjs";
import { clientsDir as installClientsDir, subscriptionProxyPort } from "../tenant/install.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";

/** A service cannot make its model call: its model is on a plan that no account is given to, or the proxy is not set up. `code` is stable for a caller to branch on. */
export class ServiceUnavailableError extends Error {
  constructor(message, code = "service_unavailable") {
    super(message);
    this.name = "ServiceUnavailableError";
    this.code = code;
  }
}

/**
 * @param {object} deps
 * @param {import("../tenant/tenant.mjs").Tenant} deps.tenant
 * @param {string} deps.serviceId - one of `ACCOUNT_SERVICE_IDS`.
 * @param {() => string} [deps.clientsDir]
 * @param {number} [deps.port]
 * @param {() => string | null} [deps.identityKey]
 * @param {typeof fetch} [deps.fetch]
 * @returns {{ serviceId: string, url: string, apiKey: () => string, accounts: (plan: "claude" | "codex") => Promise<Array<{ id: string, prefix: string }>>, prefixes: (plan: "claude" | "codex") => Promise<string[]> }}
 *   `accounts` are the ones given to the service, in the order to try them: the credential's name (what a ledger row says paid) and its prefix.
 */
export function createServiceSubscription({ tenant, serviceId, clientsDir = installClientsDir, port = subscriptionProxyPort(), identityKey = () => readServiceIdentityKey(tenant.id), fetch: fetchImpl = fetch }) {
  const root = () => credentialRootFor(tenant, clientsDir());
  const holder = serviceHolder(serviceId);
  const self = {
    serviceId,
    url: subscriptionProxyUrl(port),
    apiKey() {
      const key = readApiKey(root());
      if (!key) throw new ServiceUnavailableError(`the "${serviceId}" service cannot reach the subscription proxy: its client key is not set up for this service`, "proxy_not_configured");
      return key;
    },
    async accounts(plan) {
      const managementKey = readManagementKey(root());
      const key = identityKey();
      if (!managementKey || !key) {
        throw new ServiceUnavailableError(`the "${serviceId}" service cannot tell which account is given to it: ${!managementKey ? "the proxy's management key" : "the installation's identity key"} is not set up for this service`, "proxy_not_configured");
      }
      let accounts;
      try {
        accounts = await createProxyClient({ port, managementKey, fetch: fetchImpl }).accounts();
      } catch (err) {
        throw new ServiceUnavailableError(`the "${serviceId}" service cannot read the subscription proxy's accounts (${String(err?.message ?? err).slice(0, 120)})`, "proxy_down");
      }
      const given = accounts
        .filter((account) => account.service === plan && account.state === "ok")
        .map((account) => ({ account, pool: poolOfNote(account.note) }))
        .filter(({ pool }) => pool !== null && pool.holders.includes(holder))
        .sort((a, b) => String(a.account.addedAt).localeCompare(String(b.account.addedAt)) || a.account.name.localeCompare(b.account.name));
      if (given.length === 0) {
        throw new ServiceUnavailableError(`no ${plan === "claude" ? "Claude" : "ChatGPT"} account is given to the "${serviceId}" service: give it one in Settings, Models and accounts, or choose a model on an API key`, "no_account");
      }
      return given.map(({ account }) => ({ id: account.name, prefix: accountPrefix(key, account.name) }));
    },
    prefixes: async (plan) => (await self.accounts(plan)).map((account) => account.prefix),
  };
  return self;
}
