// A dispatched run's way to the subscription pool (LOR-811): what the dispatch service decides about it, as pure functions over the tenant and the run's record, so a test
// reads them without a run or a Settings service. The relay that serves it is `agent-relay.mjs`; the tokens it checks are `relay-tokens.mjs`.
//
// On a compose install (`features.dispatch`, `features.subscriptionProxy`) omp spends the accounts of the subscription pool its person holds, through the relay on
// the socket this service listens on in the agents' socket directory (`ASSISTANT_AGENT_SOCKETS`, `packages/core/agent-sockets.mjs`), which the agent's container reaches at its own loopback. The run is given the relay's origin and its own token, and nothing of the proxy: where the
// person holds no usable account of either plan, the run is not served by the pool at all (the installation's API key, where there is one, or a refusal at reservation).
import { servesAgentsFromPool } from "@assistant/core/agent-pool.mjs";
import { AGENT_SOCKETS_ENV, agentChannelOrigin } from "@assistant/core/agent-sockets.mjs";
import { credentialReader } from "@assistant/core/credential-reader.mjs";
import { readServiceIdentityKey } from "@assistant/core/identity-service.mjs";
import { clientsDir, subscriptionProxyPort } from "@assistant/core/install.mjs";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { readApiKey, subscriptionProxyUrl } from "@assistant/core/subscription-proxy.mjs";
import { DEFAULT_SETTINGS_PORT, SETTINGS_CREDENTIAL } from "@assistant/core/tenant.mjs";
import { PLAN_NAME, POOL_SERVICES, createPoolRoute, unavailableSentence } from "./pool-route.mjs";
import { RELAY_TOKEN_TTL_MS, defaultRelayDir, issueRelayToken, revokeRelayTokens } from "./relay-tokens.mjs";

/** Whether this dispatch service serves its coding agents from the pool: the installation does (`servesAgentsFromPool`) and the agents' socket directory is known. */
export const poolServed = (tenant, env = process.env) => servesAgentsFromPool(tenant) && Boolean(env[AGENT_SOCKETS_ENV]);

/** The relay's origin as an agent's container reaches it: the forwarder its container starts, on the container's own loopback. */
export const relayOrigin = () => agentChannelOrigin("relay");

/**
 * The person a run belongs to, as the Settings service knows them: the user id and email its record carries (a run's stamp, `scope.mjs`), or the owner's for a run with no
 * stamp. Null when there is no usable pair (an owner with no user id recorded): such a run is not served by the pool.
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ userId?: string | null, userEmail?: string | null }} record
 */
export function personOfRecord(tenant, record) {
  const ownerUserId = tenant.access?.ownerUserId ?? null;
  const owner = tenant.access?.owner ?? null;
  const userId = record.userId ?? ownerUserId;
  if (!userId) return null;
  const email = record.userEmail ?? (userId === ownerUserId ? owner : null);
  return email ? { userId, email } : null;
}

/** The route client of this installation: the Settings service on its own loopback port, with the key the head holds and the installation's identity key. */
export function tenantPoolRoute(tenant, env = process.env) {
  return createPoolRoute({
    settingsUrl: () => `http://127.0.0.1:${tenant.settings?.port ?? DEFAULT_SETTINGS_PORT}`,
    bearer: () => credentialReader(tenant, env)(SETTINGS_CREDENTIAL),
    identityKey: () => readServiceIdentityKey(tenant.id),
  });
}

/** The subscription proxy's address and client key, as the relay reads them (the key from its file at every request: a rotation applies to the next one). */
export function tenantProxy(tenant, env = process.env) {
  return {
    proxyUrl: subscriptionProxyUrl(subscriptionProxyPort(env)),
    apiKey: () => {
      const key = readApiKey(credentialRootFor(tenant, clientsDir(env)));
      if (!key) throw new Error("the subscription proxy's client key is not set up for this service");
      return key;
    },
  };
}

/**
 * The pool plans `person` holds a usable account of: `["claude"]`, `["codex"]` or both, empty when the person holds none. One route
 * read per plan, asked synchronously (a reservation is not asynchronous), so the answer is the Settings service's and not a second reading of the pool.
 * @returns {string[]}
 */
export function plansHeldSync({ route, person }) {
  return POOL_SERVICES.filter((service) => route.holdsSync({ ...person, service }));
}

/**
 * For a person who holds no usable account of either plan: the sentence that names the account they hold that is not usable right now (LOR-823), or `null` when the route lists
 * none held, so the caller says that none is given. Asked of the route again, only on the refusal path.
 * @returns {string|null}
 */
export function unavailableSentenceSync({ route, person }) {
  const parts = [];
  for (const service of POOL_SERVICES) {
    const sentence = unavailableSentence(PLAN_NAME[service], route.inspectSync?.({ ...person, service })?.unavailable);
    if (sentence !== null) parts.push(sentence);
  }
  return parts.length === 0 ? null : parts.join(" ");
}

/** The same, asked from where waiting is allowed (the start of a run). */
export async function plansHeld({ route, person }) {
  const held = [];
  for (const service of POOL_SERVICES) {
    try {
      if ((await route.route({ ...person, service })).accounts.length > 0) held.push(service);
    } catch {
      // The Settings service did not answer: this plan is not served now.
    }
  }
  return held;
}

/**
 * What a run is given of the relay, or null when the pool does not serve it: the origin, the run's own token and the plans it may spend.
 * @returns {{ origin: string, token: string, services: string[], chatgptModels: string[] } | null}
 */
export function issueRunRelay({ tenant, record, identifier, services, dir = defaultRelayDir(tenant.id), env = process.env, now }) {
  if (services.length === 0) return null;
  const person = personOfRecord(tenant, record);
  if (!person) return null;
  const token = issueRelayToken({ dir, runId: identifier, ...person, ttlMs: RELAY_TOKEN_TTL_MS, ...(now === undefined ? {} : { now }) });
  return { origin: relayOrigin(), token, services, chatgptModels: chatgptModelsOf(tenant) };
}

/** The models the tenant's ChatGPT plan offers (the ids of its `subscription` provider of service `codex`), which omp's provider for the plan lists. */
export function chatgptModelsOf(tenant) {
  const provider = (tenant.models?.providers ?? []).find((entry) => entry.kind === "subscription" && entry.service === "codex");
  return (provider?.models ?? []).map((model) => model.id);
}

/** Removes every relay token of the run. */
export const revokeRunRelay = ({ tenantId, identifier, dir = defaultRelayDir(tenantId) }) => revokeRelayTokens({ dir, runId: identifier });
