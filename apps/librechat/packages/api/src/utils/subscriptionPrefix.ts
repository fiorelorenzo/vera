/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * Whose subscription a turn spends. A model of a `subscription` provider is served by the subscription proxy
 * (CLIProxyAPI), which holds the Claude and ChatGPT accounts an administrator connected and, with `force-model-prefix` on,
 * serves a request only from the account stamped with the prefix its model carries. Each account has a prefix of its own and
 * is given to people by the Settings service (docs/servers/subscription-proxy.md, "Whose account serves a turn"). The head asks
 * that service, at every request, which accounts the session's person may spend (a signed identity of the verified session user,
 * `x-vera-identity`; nothing else names the person), and puts the first one's prefix in front of the model
 * (`<prefix>/<model>`) in the body of the request it makes to the proxy, at the very last step (the client's `fetch`). When an
 * account answers with a limit (429) or a signed-out error, the same request is sent with the next account's prefix. LibreChat's
 * own model name (ledger rows, token limits, the UI, the provider map lookup) stays unprefixed, and nothing a client sends, no
 * header and no model output can choose a prefix: the prefixes come only from the Settings service's answer to the session user.
 *
 * A prefix is shown, logged and sent nowhere but in that `model` field, and it is scrubbed from any error the proxy answers with.
 *
 * Fail closed: no user, no key, no answer from the Settings service, no account given to the person, or no readable model on a
 * subscription endpoint is answered with the same clear error and nothing is sent; there is no unprefixed fallback. A person
 * with no usable account for the service gets the proxy's "unknown provider for model" / `auth_unavailable`, replaced by the
 * same text.
 */
import { createHmac } from 'node:crypto';
import { SystemRoles } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';

/** The provider kind `TENANT_MODEL_PROVIDERS` carries for a model served by the subscription proxy. */
export const SUBSCRIPTION_PROVIDER_KIND = 'subscription';

/**
 * The code the refusal carries in its error body, and the `type` of the payload the chat stores for it: the client maps it to
 * the sentence in the person's language (`com_error_subscription_account_missing`).
 */
export const SUBSCRIPTION_ACCOUNT_CODE = 'subscription_account_missing';

/** What the model client's error says when they have no usable account for the model. Never about another person. */
export const SUBSCRIPTION_ACCOUNT_MESSAGE =
  'This model runs on a Claude or ChatGPT subscription, and no usable account is given to you for it. Open Settings, Models and accounts, to connect or reconnect your own account, or ask an administrator to give you one, then send the message again.';

const KEY_CHARS = 32;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
/** An account's (or, for an earlier one, a person's) prefix as the proxy's credential carries it. */
const PREFIX = /^[ua][0-9a-f]{24}$/;
/** An account id as the proxy's credential carries it; the only shape a picked account is read in. */
const ACCOUNT_ID = /^[A-Za-z0-9._@+-]{1,200}$/;
const IDENTITY_TTL_SEC = 60;
const ROUTE_TIMEOUT_MS = 5000;
/** How many of a person's accounts one request tries before the last answer is the person's. */
const MAX_ATTEMPTS = 8;
/** The proxy's refusals for a model no account answers to (the person has none, or none is usable). */
const NO_ACCOUNT = /unknown provider for model|auth_unavailable/i;
/** Answers after which the person's next account may serve the same request: a limit, or a signed-out account. */
const TRY_NEXT_STATUS = new Set([401, 403, 429]);

type SubscriptionFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Which prefixes (accounts) `uid`'s turn on `service` may try, in order; null when that cannot be told. */
export type SubscriptionRoutes = (who: {
  service: string;
  uid: string;
  email: string;
  /** The model of the request, unprefixed: only accounts that grant it are returned. */
  model: string;
  /** The account the person picked (`#<account id>` of the model reference): tried first, alone when their switch is off. */
  account?: string;
}) => Promise<string[] | null>;

/** The models of `endpoint` in `TENANT_MODEL_PROVIDERS`, read on every call; absent or invalid JSON is none. */
function endpointModels(endpoint?: string | null): object | undefined {
  const raw = process.env.TENANT_MODEL_PROVIDERS;
  if (typeof endpoint !== 'string' || endpoint === '' || typeof raw !== 'string') {
    return undefined;
  }
  let map: unknown;
  try {
    map = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (map == null || typeof map !== 'object') {
    return undefined;
  }
  const models: unknown = Object.getOwnPropertyDescriptor(map, endpoint)?.value;
  return models != null && typeof models === 'object' ? models : undefined;
}

const isSubscriptionEntry = (entry: unknown): boolean =>
  entry != null &&
  typeof entry === 'object' &&
  'providerKind' in entry &&
  entry.providerKind === SUBSCRIPTION_PROVIDER_KIND;

/**
 * How `model` on `endpoint` is served: `'subscription'` for a model the provider map lists as one, and for any model of an
 * endpoint whose every listed model is (a provider's own endpoint: an unlisted model there can only be the proxy's);
 * `'other'` for a model of another kind on the same endpoint name (an omp gateway or a direct key); `'none'` when the
 * endpoint has no subscription model at all.
 */
export function subscriptionKindOf(
  endpoint: string | null | undefined,
  model: string | null | undefined,
): 'subscription' | 'other' | 'none' {
  const models = endpointModels(endpoint);
  const entries = models == null ? [] : Object.values(models);
  if (!entries.some(isSubscriptionEntry)) {
    return 'none';
  }
  if (entries.every(isSubscriptionEntry)) {
    return 'subscription';
  }
  const entry: unknown =
    typeof model === 'string' ? Object.getOwnPropertyDescriptor(models, model)?.value : undefined;
  return isSubscriptionEntry(entry) ? 'subscription' : 'other';
}

/** The refusal the model client gets instead of a request: a 400 in both providers' error shapes, whose message is the text. */
function refusal(): Response {
  return new Response(
    JSON.stringify({
      type: 'error',
      message: SUBSCRIPTION_ACCOUNT_MESSAGE,
      error: {
        type: 'invalid_request_error',
        code: SUBSCRIPTION_ACCOUNT_CODE,
        message: SUBSCRIPTION_ACCOUNT_MESSAGE,
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
}

function readField(value: unknown, key: string): unknown {
  if (value == null || typeof value !== 'object') {
    return undefined;
  }
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * Whether a model client's error is {@link refusal}: the Anthropic SDK keeps the response body as `error` (the code is under
 * `error.error`), the OpenAI SDK keeps the body's `error` as `error` and its `code` on the error itself. The text is the last
 * resort for a client that keeps neither.
 */
export function isSubscriptionAccountRefusal(error: unknown): boolean {
  const body = readField(error, 'error');
  const codes = [
    readField(error, 'code'),
    readField(body, 'code'),
    readField(readField(body, 'error'), 'code'),
  ];
  if (codes.includes(SUBSCRIPTION_ACCOUNT_CODE)) {
    return true;
  }
  const message = readField(error, 'message');
  return typeof message === 'string' && message.includes(SUBSCRIPTION_ACCOUNT_MESSAGE);
}

/** The request body as text when it is one the SDKs send for a JSON call, else undefined. */
function bodyText(body: unknown): string | undefined {
  if (typeof body === 'string') {
    return body;
  }
  if (body instanceof Uint8Array) {
    return new TextDecoder().decode(body);
  }
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(body));
  }
  return undefined;
}

/**
 * What a request to the proxy answered with, for the person: the proxy's "no account answers to this model" replaced by
 * {@link SUBSCRIPTION_ACCOUNT_MESSAGE}, and the account's prefix removed from any other error text.
 */
function forPerson(response: Response, text: string, prefix: string): Response {
  if (NO_ACCOUNT.test(text)) {
    return refusal();
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(text.split(`${prefix}/`).join(''), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The service (`claude` or `codex`) a model is served by, from the provider map, or undefined when the map does not say. */
function serviceOf(endpoint: string | null | undefined, model: string): string | undefined {
  const models = endpointModels(endpoint);
  if (models == null) {
    return undefined;
  }
  const entry: unknown = Object.getOwnPropertyDescriptor(models, model)?.value;
  const own = serviceOfEntry(entry);
  if (own != null) {
    return own;
  }
  /** An unlisted model of an endpoint whose every subscription model is on one service can only be that service's. */
  const services = new Set(Object.values(models).filter(isSubscriptionEntry).map(serviceOfEntry));
  return services.size === 1 ? [...services][0] : undefined;
}

function serviceOfEntry(entry: unknown): string | undefined {
  const service: unknown =
    entry != null && typeof entry === 'object' && 'service' in entry ? entry.service : undefined;
  return service === 'claude' || service === 'codex' ? service : undefined;
}

/** The signed identity the Settings service reads (`x-vera-identity`, audience `settings`): byte for byte `tenantIdentity.js`. */
function signedIdentity(uid: string, email: string, key: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    uid,
    email: email.toLowerCase(),
    iat,
    exp: iat + IDENTITY_TTL_SEC,
    aud: 'settings',
  };
  const body = `v1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

/**
 * The prefixes of the accounts the Settings service gives `uid`'s turn on `service`, in the order to try them, or null when the
 * service cannot be asked (no address, no key, no signable identity, an error). The person is the signed identity of the
 * verified session: the query carries the service (from the provider map), the model of the request and the account the person picked (read from
 * the session user, set only from a stored reference the head validated), never anything else.
 */
export const accountPrefixes: SubscriptionRoutes = async ({
  service,
  uid,
  email,
  model,
  account,
}) => {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const bearer = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  const key = process.env.VERA_IDENTITY_KEY ?? '';
  if (base === '' || bearer === '' || key.length < KEY_CHARS) {
    return null;
  }
  const response = await globalThis.fetch(
    `${base}/v1/accounts/route?service=${encodeURIComponent(service)}&model=${encodeURIComponent(model)}` +
      (account != null ? `&account=${encodeURIComponent(account)}` : ''),
    {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${bearer}`,
        'x-vera-identity': signedIdentity(uid, email, key),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    return null;
  }
  const answer: unknown = await response.json();
  const accounts: unknown =
    answer != null && typeof answer === 'object' && 'accounts' in answer
      ? answer.accounts
      : undefined;
  if (!Array.isArray(accounts)) {
    return null;
  }
  const seen = new Set<string>();
  for (const account of accounts as unknown[]) {
    const prefix: unknown =
      account != null && typeof account === 'object' && 'prefix' in account
        ? account.prefix
        : undefined;
    if (typeof prefix === 'string' && PREFIX.test(prefix)) {
      seen.add(prefix);
    }
  }
  return [...seen].slice(0, MAX_ATTEMPTS);
};

/**
 * A `fetch` for an endpoint's model client that rewrites the `model` of a subscription model's request to
 * `<prefix>/<model>`, one account's prefix at a time, from the accounts the Settings service says the session `user` may
 * spend (asked at every call, so taking an account away applies on the next request), or `undefined` when `endpoint` has no
 * subscription model. A request for a model of another kind on the same endpoint name passes through untouched. `baseFetch`
 * (default `globalThis.fetch`, read per call) does the sending; `routes` (default: the Settings service over loopback) answers
 * which prefixes the user may try, in order, and is the test seam.
 */
export function subscriptionFetch({
  endpoint,
  user,
  baseFetch,
  routes,
}: {
  endpoint?: string | null;
  user?: Partial<IUser> | null;
  baseFetch?: SubscriptionFetch;
  routes?: SubscriptionRoutes;
}): SubscriptionFetch | undefined {
  if (subscriptionKindOf(endpoint, undefined) === 'none') {
    return undefined;
  }
  /** Only the id and email are kept, from the verified session at the time the client is built. */
  const id = String(user?.id ?? user?._id ?? '');
  const uid = UID.test(id) ? id : undefined;
  const email = String(user?.email ?? '').trim();
  const picked: unknown = (user as { subscriptionAccount?: unknown } | null | undefined)
    ?.subscriptionAccount;
  const account = typeof picked === 'string' && ACCOUNT_ID.test(picked) ? picked : undefined;
  /** A guest has no signed identity (`tenantIdentity.js`): it has no account to spend either. */
  const guest = user?.role === SystemRoles.GUEST;
  const person = !guest && uid != null && EMAIL.test(email) ? { uid, email } : undefined;
  return async (input, init) => {
    const send = baseFetch ?? globalThis.fetch;
    const text = bodyText(init?.body);
    let parsed: Record<string, unknown> | undefined;
    if (text != null) {
      try {
        const value: unknown = JSON.parse(text);
        if (value != null && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        parsed = undefined;
      }
    }
    const model = typeof parsed?.model === 'string' ? parsed.model : undefined;
    const kind = subscriptionKindOf(endpoint, model);
    if (kind === 'none' || kind === 'other') {
      return send(input, init);
    }
    if (init?.body != null && (parsed == null || model == null)) {
      /** A call the head cannot read the model of, on a subscription endpoint: never sent unprefixed. */
      return refusal();
    }
    if (parsed == null || model == null) {
      /** A call with no body (a model list): no account is spent. */
      return send(input, init);
    }
    const service = serviceOf(endpoint, model);
    if (person == null || service == null) {
      return refusal();
    }
    let prefixes: string[] | null;
    try {
      prefixes = await (routes ?? accountPrefixes)({
        service,
        model,
        ...(account != null ? { account } : {}),
        ...person,
      });
    } catch {
      prefixes = null;
    }
    if (prefixes == null || prefixes.length === 0) {
      return refusal();
    }
    const headers = new Headers(init?.headers);
    headers.delete('content-length');
    for (const [index, prefix] of prefixes.entries()) {
      const response = await send(input, {
        ...init,
        headers,
        body: JSON.stringify({ ...parsed, model: `${prefix}/${model}` }),
      });
      if (response.ok) {
        return response;
      }
      const failure = await response.text();
      const another = index < prefixes.length - 1;
      if (another && (TRY_NEXT_STATUS.has(response.status) || NO_ACCOUNT.test(failure))) {
        continue;
      }
      return forPerson(response, failure, prefix);
    }
    return refusal();
  };
}
