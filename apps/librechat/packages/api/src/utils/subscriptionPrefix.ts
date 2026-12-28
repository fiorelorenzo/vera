/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Whose subscription a turn spends. A model of a `subscription` provider is served by the subscription proxy
 * (CLIProxyAPI), which holds the Claude and ChatGPT accounts an administrator connected and, with `force-model-prefix` on,
 * serves a request only from the account stamped with the prefix its model carries. Each account has a prefix of its own and
 * is given to people by the Settings service (docs/operate/subscription-proxy.md, "Whose account serves a turn"). The head asks
 * that service, at every request, which accounts the session's person may spend (a signed identity of the verified session user,
 * `x-vera-identity`; nothing else names the person), and puts the first one's prefix in front of the model
 * (`<prefix>/<model>`) in the body of the request it makes to the proxy, at the very last step (the client's `fetch`). When an
 * account answers with a limit (429) or a signed-out error, the same request is sent with the next account's prefix. LibreChat's
 * own model name (ledger rows, token limits, the UI, the provider map lookup) stays unprefixed, and nothing a client sends, no
 * header and no model output can choose a prefix: the prefixes come only from the Settings service's answer to the session user.
 *
 * A prefix is shown, logged and sent nowhere but in that `model` field, and it is scrubbed from any error the proxy answers with.
 *
 * Fail closed: no user, no key, no account given to the person, or no readable model on a subscription endpoint is answered with
 * the same clear error and nothing is sent; there is no unprefixed fallback. A person with no usable account for the service gets
 * the proxy's "unknown provider for model" / `auth_unavailable`, replaced by the same text. Where the head found nothing of the
 * person's that can answer the voice (`tenantModel.voiceModelFor`), the refusal says which way: nothing is theirs, or what is does
 * not work now.
 *
 * The head may have asked for the accounts of the first call together with the model (`user.subscriptionRoutes`): that call takes
 * them instead of asking again.
 *
 * An update or a Settings change replaces the Settings service and the proxy while chats run. A call that finds one of them away
 * (nothing listens at its address, or the Settings service answers with a 5xx) waits for it, up to {@link AWAY_MS}, and only then ends
 * with an error that says so ({@link SUBSCRIPTION_AWAY_CODE}). Only a connection that was never made is tried again on the proxy: a
 * request it may have read is not.
 */
import { isOutsiderRole } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import { resolveTenantPlaceholders } from './tenantPlaceholders';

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

/** Nothing that is theirs can answer the voice: no account and no key is given to them. */
export const SUBSCRIPTION_NO_MODEL_CODE = 'subscription_no_model';
export const SUBSCRIPTION_NO_MODEL_MESSAGE =
  'No model is given to you. Open Settings, Models and accounts, to connect your own Claude or ChatGPT account, or ask an administrator to give you one, then send the message again.';

/** What could answer the voice is theirs and does not work now (signed out, switched off, in error). */
export const SUBSCRIPTION_UNAVAILABLE_CODE = 'subscription_account_unavailable';
export const SUBSCRIPTION_UNAVAILABLE_MESSAGE =
  'The account that would answer you is signed out or not working right now. Open Settings, Models and accounts, to sign it in again, or ask an administrator, then send the message again.';

/** The code and the text when the Settings service or the proxy did not come back in time: not a missing account. */
export const SUBSCRIPTION_AWAY_CODE = 'subscription_service_away';
export const SUBSCRIPTION_AWAY_MESSAGE =
  'The part of Vera that serves the Claude and ChatGPT subscriptions is not answering, so the model was not asked. It may be restarting: send the message again in a minute.';

/** Every refusal of the head's own, by its code, with the text the model client's error carries. */
export const SUBSCRIPTION_REFUSALS: Readonly<Record<string, string>> = {
  [SUBSCRIPTION_ACCOUNT_CODE]: SUBSCRIPTION_ACCOUNT_MESSAGE,
  [SUBSCRIPTION_NO_MODEL_CODE]: SUBSCRIPTION_NO_MODEL_MESSAGE,
  [SUBSCRIPTION_UNAVAILABLE_CODE]: SUBSCRIPTION_UNAVAILABLE_MESSAGE,
  [SUBSCRIPTION_AWAY_CODE]: SUBSCRIPTION_AWAY_MESSAGE,
};

/** The refusal for the reason the Settings service gave for the voice (`resolveModel`); every other reason is a missing account. */
const REASON_CODES: Readonly<Record<string, string>> = {
  no_model: SUBSCRIPTION_NO_MODEL_CODE,
  account_unavailable: SUBSCRIPTION_UNAVAILABLE_CODE,
  proxy_unreachable: SUBSCRIPTION_AWAY_CODE,
};

/** How long the accounts asked with the model are good for the first call. */
const KEPT_ROUTE_MS = 30_000;

/** How long a call waits for a service that is away, and how often it looks. */
export const AWAY_MS = 90_000;
const AWAY_STEP_MS = 1500;
/** No connection was made: the name does not resolve or nothing listens there, as while a container is replaced. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']);

const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
/** An account's (or, for an earlier one, a person's) prefix as the proxy's credential carries it. */
const PREFIX = /^[ua][0-9a-f]{24}$/;
/** An account id as the proxy's credential carries it; the only shape a picked account is read in. */
const ACCOUNT_ID = /^[A-Za-z0-9._@+-]{1,200}$/;
const ROUTE_TIMEOUT_MS = 5000;
/** How many of a person's accounts one request tries before the last answer is the person's. */
const MAX_ATTEMPTS = 8;
/** The proxy's refusals for a model no account answers to (the person has none, or none is usable). */
const NO_ACCOUNT = /unknown provider for model|auth_unavailable/i;
/** Answers after which the person's next account may serve the same request: a limit, or a signed-out account. */
const TRY_NEXT_STATUS = new Set([401, 403, 429]);

type SubscriptionFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Which prefixes (accounts) `uid`'s turn on `service` may try, in order; null when that cannot be told. Throws while the service is away. */
export type SubscriptionRoutes = (who: {
  service: string;
  uid: string;
  email: string;
  /** The person's membership, where their account names one. */
  tenantId?: string;
  /** The model of the request, unprefixed: only accounts that grant it are returned. */
  model: string;
  /** The account the person picked (`#<account id>` of the model reference): tried first, alone when their switch is off. */
  account?: string;
  /** The picked account or none, whatever the person's switch says. */
  only?: boolean;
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
function refusal(
  code: string = SUBSCRIPTION_ACCOUNT_CODE,
  message: string = SUBSCRIPTION_ACCOUNT_MESSAGE,
): Response {
  return new Response(
    JSON.stringify({
      type: 'error',
      message,
      error: { type: 'invalid_request_error', code, message },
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
 * The code of {@link refusal} when a model client's error is one, else undefined: the Anthropic SDK keeps the response body as `error` (the code is under
 * `error.error`), the OpenAI SDK keeps the body's `error` as `error` and its `code` on the error itself. The text is the last
 * resort for a client that keeps neither.
 */
export function subscriptionRefusalCode(error: unknown): string | undefined {
  const body = readField(error, 'error');
  const codes = [
    readField(error, 'code'),
    readField(body, 'code'),
    readField(readField(body, 'error'), 'code'),
  ];
  const message = readField(error, 'message');
  return Object.entries(SUBSCRIPTION_REFUSALS).find(
    ([code, text]) =>
      codes.includes(code) || (typeof message === 'string' && message.includes(text)),
  )?.[0];
}

/** Whether a `fetch` failed before anything was sent. Node keeps the reason under `cause`, one per address it tried. */
function neverConnected(error: unknown): boolean {
  const cause = readField(error, 'cause');
  const each: unknown = readField(cause, 'errors');
  const causes = Array.isArray(each) && each.length > 0 ? each : [cause];
  return causes.every((one) => NOT_CONNECTED.has(String(readField(one, 'code'))));
}

/** {@link AWAY_STEP_MS}, or less when the call is stopped: the signal's reason is thrown then. */
export function pause(signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, AWAY_STEP_MS);
    signal?.addEventListener('abort', stop, { once: true });
  });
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

/** The signed identity the Settings service reads (audience `settings`), by the head's one signer (`tenantPlaceholders.ts`); empty when it cannot sign. */
export function settingsIdentity(uid: string, email: string, tenantId?: string): string {
  const signed = resolveTenantPlaceholders('{{VERA_IDENTITY:settings}}', {
    id: uid,
    email,
    tenantId,
  });
  return signed.includes('{{') ? '' : signed;
}

/**
 * The prefixes of the accounts the Settings service gives `uid`'s turn on `service`, in the order to try them, or null when the
 * service cannot be asked (no address, no key, no signable identity) or refuses. It throws while the service is away. The person is the signed identity of the
 * verified session: the query carries the service (from the provider map), the model of the request and the account the person picked (read from
 * the session user, set only from a stored reference the head validated), never anything else.
 */
export const accountPrefixes: SubscriptionRoutes = async ({
  service,
  uid,
  email,
  tenantId,
  model,
  account,
  only,
}) => {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const bearer = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  if (base === '' || bearer === '') {
    return null;
  }
  const identity = settingsIdentity(uid, email, tenantId);
  if (identity === '') {
    return null;
  }
  const response = await globalThis.fetch(
    `${base}/v1/accounts/route?service=${encodeURIComponent(service)}&model=${encodeURIComponent(model)}` +
      (account != null ? `&account=${encodeURIComponent(account)}` : '') +
      (only === true ? '&only=1' : ''),
    {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${bearer}`,
        'x-vera-identity': identity,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    },
  );
  if (response.status >= 500) {
    throw new Error(`the Settings service answered ${response.status}`);
  }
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

/** The refusal of a turn with no account to spend, in the words of the reason the head found for the voice, where it did. */
function noAccount(user: object | null | undefined): Response {
  const reason: unknown = readField(user, 'subscriptionRefusal');
  const code = typeof reason === 'string' ? REASON_CODES[reason] : undefined;
  return code == null ? refusal() : refusal(code, SUBSCRIPTION_REFUSALS[code]);
}

/**
 * The prefixes asked with the model for this service, model and account, taken once: `tenantChoices.keepRoute` put them on the
 * session user. Undefined when there are none, or they are old.
 */
function takeKeptRoute(
  user: object | null | undefined,
  service: string,
  model: string,
  account: string | undefined,
): string[] | undefined {
  const routes = readField(user, 'subscriptionRoutes') as Record<string, unknown> | undefined;
  const key = `${service}/${model}`;
  const kept: unknown = routes == null ? undefined : routes[key];
  if (routes == null || kept == null) {
    return undefined;
  }
  delete routes[key];
  const at = readField(kept, 'at');
  const prefixes = readField(kept, 'prefixes');
  const fresh = typeof at === 'number' && Date.now() - at < KEPT_ROUTE_MS;
  if (!fresh || readField(kept, 'account') !== (account ?? null) || !Array.isArray(prefixes)) {
    return undefined;
  }
  const usable = (prefixes as unknown[]).filter(
    (prefix): prefix is string => typeof prefix === 'string' && PREFIX.test(prefix),
  );
  return usable.length > 0 ? usable.slice(0, MAX_ATTEMPTS) : undefined;
}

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
  /** A guest or a person account has no signed identity (`tenantIdentity.js`): it has no account to spend either. */
  const outsider = isOutsiderRole(user?.role);
  const person =
    !outsider && uid != null && EMAIL.test(email)
      ? { uid, email, tenantId: user?.tenantId }
      : undefined;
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
    const deadline = Date.now() + AWAY_MS;
    let prefixes: string[] | null | undefined = takeKeptRoute(user, service, model, account);
    while (prefixes === undefined) {
      try {
        prefixes = await (routes ?? accountPrefixes)({
          service,
          model,
          ...(account != null ? { account } : {}),
          ...person,
        });
      } catch {
        if (Date.now() >= deadline) {
          return refusal(SUBSCRIPTION_AWAY_CODE, SUBSCRIPTION_AWAY_MESSAGE);
        }
        await pause(init?.signal);
      }
    }
    if (prefixes == null || prefixes.length === 0) {
      return noAccount(user);
    }
    const headers = new Headers(init?.headers);
    headers.delete('content-length');
    for (const [index, prefix] of prefixes.entries()) {
      const request = {
        ...init,
        headers,
        body: JSON.stringify({ ...parsed, model: `${prefix}/${model}` }),
      };
      let response: Response | undefined;
      while (response === undefined) {
        try {
          response = await send(input, request);
        } catch (error) {
          if (!neverConnected(error)) {
            throw error;
          }
          if (Date.now() >= deadline) {
            return refusal(SUBSCRIPTION_AWAY_CODE, SUBSCRIPTION_AWAY_MESSAGE);
          }
          await pause(init?.signal);
        }
      }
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
