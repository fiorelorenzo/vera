/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A person's own API key of a model provider (docs/develop/head/settings.md, "A person's own API key"). The head notes on the person's record
 * which providers they added a key for; only for those people does it ask the Settings service, with a signed identity of its own audience,
 * what a call on a provider spends, when the model client is built. With a key of their own, that is the client's key and nothing else is: a
 * refusal or an empty balance is said in plain words and no other key is tried. A key that is stored but switched off (the permission taken
 * away, the provider moved) refuses the call, and so does a service that cannot say, after waiting for it. A key that has answered once in a
 * request is never replaced by another payer later in the same request, removed or not.
 *
 * The key is held only in the options of the client being built. It is never logged, and the provider's own words about it (which may repeat
 * part of it) are replaced before anything reads the error.
 *
 * A person account (`PERSON`, in a team and not in the installation) spends a key of their own or nothing: for them {@link ownKeyFor} is the
 * one place that decides who pays, everything that would spend the installation's asks it, and it answers their key or `own_key_needed`
 * (docs/develop/head/settings.md, "A person account never spends the installation's money").
 */
import mongoose from 'mongoose';
import { setTimeout as sleep } from 'node:timers/promises';
import { isOutsiderRole } from 'librechat-data-provider';
import { logger, runAsSystem } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { Model } from 'mongoose';
import { resolveTenantPlaceholders } from './tenantPlaceholders';
import { AWAY_MS, pause } from './subscriptionPrefix';
import { ownKeyRecordOf } from './env';
import { ownVendorOf } from './ownVendors';

export const OWN_KEY_OFF_CODE = 'own_key_off';
export const OWN_KEY_REFUSED_CODE = 'own_key_refused';
export const OWN_KEY_NO_CREDIT_CODE = 'own_key_no_credit';
export const OWN_KEY_AWAY_CODE = 'own_key_service_away';
export const OWN_KEY_NEEDED_CODE = 'own_key_needed';

/** Every refusal of a person's own key, by its code, with the English text for a client that cannot word the code. */
export const OWN_KEY_REFUSALS: Readonly<Record<string, string>> = {
  [OWN_KEY_OFF_CODE]:
    'Your own API key for this provider was switched off or removed, so nothing more was sent. Send the message again, or remove the key in Settings if it is still there.',
  [OWN_KEY_REFUSED_CODE]:
    'The provider refused your own API key, so nothing else was tried. Add it again in Settings, or remove it to use the models your role gives you.',
  [OWN_KEY_NO_CREDIT_CODE]:
    'Your own API key has no credit or quota left, so nothing else was tried. Add credit with the provider, or remove the key in Settings.',
  [OWN_KEY_AWAY_CODE]:
    'Vera could not check whether you pay with your own API key, so the model was not asked. Send the message again in a minute.',
  [OWN_KEY_NEEDED_CODE]:
    'This needs an API key of your own: add your key in Settings, under Models and accounts. Nothing was sent to a model.',
};

/** `SystemRoles.PERSON`, written out: this module is widely required, and several specs replace the provider package with a partial mock. */
const PERSON_ROLE = 'PERSON';

/** Whether `user` may spend nothing but a key of their own: a person account. A guest and somebody of the installation may spend its keys. */
export function spendsOwnKeyOnly(user?: { role?: string } | null): boolean {
  return user?.role === PERSON_ROLE;
}

/** The refusal a person account gets where no key of theirs can pay. */
export function ownKeyNeededError(): Error {
  return refusalError(OWN_KEY_NEEDED_CODE);
}

/**
 * The role who pays is decided by: the caller's, else the record's. In a process that keeps a record of people (the head), somebody with no
 * record, or a role that cannot be read, is refused like a person account: a member always has a record, so a doubt never pays. So is a
 * person account named without its role: only a role on the request reaches the vendor's address (`endpoints/ownVendor.ts`), and their key is
 * never sent anywhere else.
 */
async function payerRole(user: Partial<IUser>, uid: string): Promise<string | undefined> {
  const User = people();
  if (user.role || User == null) {
    return user.role;
  }
  let role: string | undefined;
  try {
    role = mongoose.isValidObjectId(uid)
      ? (await User.findById(uid).select('role').lean<Pick<IUser, 'role'>>())?.role
      : undefined;
  } catch (error) {
    logger.error('[ownKey] could not read who pays', error);
  }
  if (!role || role === PERSON_ROLE) {
    throw ownKeyNeededError();
  }
  return role;
}

/** The provider kinds a person may bring a key for (`OWN_KEY_KINDS`, `src/providers/model-providers.mjs`). */
const KEY_KINDS: Readonly<Record<string, true>> = {
  anthropic: true,
  openai: true,
  google: true,
  'openai-compatible': true,
};
const ASK_TIMEOUT_MS = 5000;
const UID = /^[A-Za-z0-9_-]{1,64}$/;

/** The head's record of people, where this process keeps one. */
const people = (): Model<IUser> | undefined => mongoose.models.User as Model<IUser> | undefined;

/** The providers `uid` added a key of their own for, as the head noted them; null where this process keeps no record of people. */
export async function ownKeyHoldings(uid: string): Promise<string[] | null> {
  const User = people();
  if (User == null) {
    return null;
  }
  if (!mongoose.isValidObjectId(uid)) {
    return [];
  }
  const found = await User.findById(uid)
    .select('+ownKeyProviders')
    .lean<Pick<IUser, 'ownKeyProviders'>>();
  return found?.ownKeyProviders ?? [];
}

/** Notes that `uid` has a key of their own for `providers`, and answers what was noted before. Throws where it cannot be written. */
export async function noteOwnKeyHolder(uid: string, providers: string[]): Promise<string[]> {
  const User = people();
  if (User == null) {
    throw new Error('the head keeps no record of people');
  }
  const before = await User.findByIdAndUpdate(uid, {
    $addToSet: { ownKeyProviders: { $each: providers } },
  })
    .select('+ownKeyProviders')
    .lean<Pick<IUser, 'ownKeyProviders'>>();
  return before?.ownKeyProviders ?? [];
}

/** Takes back the note that `uid` has a key for `provider`. */
export async function forgetOwnKeyHolder(uid: string, provider: string): Promise<void> {
  await people()?.updateOne({ _id: uid }, { $pull: { ownKeyProviders: provider } });
}

const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 5 * 60_000;

/** Who keeps a key, of which providers, as the service's index has it: ids only. Throws until the service answers. */
async function readHolders(base: string, bearer: string): Promise<[string, string[]][]> {
  const response = await globalThis.fetch(`${base}/v1/accounts/own-key-holders`, {
    headers: { accept: 'application/json', authorization: `Bearer ${bearer}` },
    redirect: 'error',
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`the Settings service answered ${response.status}`);
  }
  const { holders } = (await response.json()) as { holders?: unknown };
  if (!Array.isArray(holders)) {
    throw new Error('the Settings service listed no holders');
  }
  return holders.flatMap((holder: unknown): [string, string[]][] => {
    if (holder == null || typeof holder !== 'object' || !('userId' in holder)) {
      return [];
    }
    const { userId } = holder;
    const providers = 'providers' in holder ? holder.providers : undefined;
    return typeof userId === 'string' &&
      mongoose.isValidObjectId(userId) &&
      Array.isArray(providers)
      ? [[userId, providers.filter((provider): provider is string => typeof provider === 'string')]]
      : [];
  });
}

/**
 * Adds the notes the head's record lacks for the keys the Settings service holds (a head database restored from before a key was added), so
 * that key is spent again without its person doing anything. Run once at start and never awaited by a chat: it asks, with the head's bearer
 * alone, until the service has answered and the notes are written. It only adds: a key removed between the answer and the write keeps a note
 * that costs that person a question to the service, which answers that they have none.
 */
export async function syncOwnKeyHolders({
  firstRetryMs = FIRST_RETRY_MS,
}: { firstRetryMs?: number } = {}): Promise<void> {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const bearer = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  if (base === '' || bearer === '') {
    return;
  }
  for (let wait = firstRetryMs; ; wait = Math.min(wait * 2, LAST_RETRY_MS)) {
    try {
      const holders = await readHolders(base, bearer);
      await runAsSystem(async () => {
        for (const [userId, providers] of holders) {
          await noteOwnKeyHolder(userId, providers);
        }
      });
      if (wait !== firstRetryMs) {
        logger.info('[ownKey] learnt who keeps a key of their own');
      }
      return;
    } catch (error) {
      if (wait === firstRetryMs) {
        logger.warn(
          '[ownKey] could not learn who keeps a key of their own yet; asking again until it can',
          error,
        );
      }
      await sleep(wait, undefined, { ref: false });
    }
  }
}

/**
 * A signed identity only the question about a key accepts: what the head signs for the rest of the Settings service reads no key. The role
 * goes with it: without it the head would sign a person account as a member.
 */
function keyIdentity(uid: string, email: string, role?: string, tenantId?: string): string {
  const signed = resolveTenantPlaceholders('{{VERA_IDENTITY:own-key}}', {
    id: uid,
    email,
    role,
    tenantId,
  });
  return signed.includes('{{') ? '' : signed;
}

/** The provider id of `model` on `endpoint` that takes a person's own key, from `TENANT_MODEL_PROVIDERS`; an unlisted model is the endpoint's one provider's. */
function keyProviderOf(endpoint: string, model: string | undefined): string | undefined {
  let map: unknown;
  try {
    map = JSON.parse(process.env.TENANT_MODEL_PROVIDERS ?? '');
  } catch {
    return undefined;
  }
  if (map == null || typeof map !== 'object') {
    return undefined;
  }
  const models: unknown = Object.getOwnPropertyDescriptor(map, endpoint)?.value;
  if (models == null || typeof models !== 'object') {
    return undefined;
  }
  const providerOf = (entry: unknown): string | undefined => {
    const { providerId, providerKind } = (entry ?? {}) as Record<string, unknown>;
    return typeof providerId === 'string' &&
      Object.prototype.hasOwnProperty.call(KEY_KINDS, String(providerKind))
      ? providerId
      : undefined;
  };
  const listed: unknown =
    model == null ? undefined : Object.getOwnPropertyDescriptor(models, model)?.value;
  if (listed != null) {
    return providerOf(listed);
  }
  const all = new Set(Object.values(models).map(providerOf));
  return all.size === 1 ? [...all][0] : undefined;
}

const refusalError = (code: string): Error => new Error(JSON.stringify({ type: code }));

/** One question to the service: its answer, or undefined to ask again. A refusal of the question cannot get better, and throws. */
async function askOnce(url: string, headers: Record<string, string>): Promise<unknown> {
  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (response.ok) {
      return await response.json();
    }
  } catch {
    return undefined;
  }
  if (response.status >= 500) {
    return undefined;
  }
  throw refusalError(OWN_KEY_AWAY_CODE);
}

/**
 * Who pays for a call on `endpoint`: the person's own key for the provider that serves `model` there, or undefined where they pay nothing of
 * their own: no Settings service, no such provider, a guest, or no key added. Asked every time a client is built, so removing a key or a
 * permission applies at the next request. Throws the typed refusal (`own_key_off`, `own_key_service_away`) instead of letting another key be
 * spent. For a person account ({@link spendsOwnKeyOnly}) it never answers undefined: where there is no key of theirs it throws
 * `own_key_needed`. `keyless` says the call cannot take a person's own key (Vertex, Azure, Bedrock, an address or a key the person typed into
 * the head, a tool or a service on the installation's key).
 */
export async function ownKeyFor({
  user,
  endpoint,
  model,
  signal,
  keyless = false,
}: {
  user?: Partial<IUser> | null;
  endpoint: string;
  model?: string;
  signal?: AbortSignal;
  keyless?: boolean;
}): Promise<string | undefined> {
  /* With no person at all (a model list) there is nobody's key to spend. */
  if (user == null) {
    return undefined;
  }
  const uid = String(user.id ?? user._id ?? '');
  const role = await payerRole(user, uid);
  const only = role === PERSON_ROLE;
  /** What a call with no key of theirs comes to: the installation's for its own people, a refusal for a person account. */
  const none = (): undefined => {
    if (only) {
      throw ownKeyNeededError();
    }
    return undefined;
  };
  if (keyless) {
    return none();
  }
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const bearer = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  /* A person account reaches the product's own vendors alone, never a provider of the installation. */
  const providerFor = only ? ownVendorOf : keyProviderOf;
  const provider = base === '' || bearer === '' ? undefined : providerFor(endpoint, model);
  const email = String(user.email ?? '').trim();
  if (provider == null || (!only && isOutsiderRole(role)) || uid === '') {
    return none();
  }
  const answered = ownKeyRecordOf(user);
  /* Somebody who added no key is nobody the service is asked about: their chats neither wait for it nor depend on it. */
  if ((await ownKeyHoldings(uid))?.length === 0) {
    if (!only && answered.includes(provider)) {
      throw refusalError(OWN_KEY_OFF_CODE);
    }
    return none();
  }
  const identity =
    UID.test(uid) && email !== '' ? keyIdentity(uid, email, role, user.tenantId) : '';
  if (identity === '') {
    throw refusalError(OWN_KEY_AWAY_CODE);
  }
  const deadline = Date.now() + AWAY_MS;
  let answer: unknown;
  while (answer === undefined) {
    answer = await askOnce(`${base}/v1/accounts/own-key?provider=${encodeURIComponent(provider)}`, {
      accept: 'application/json',
      authorization: `Bearer ${bearer}`,
      'x-vera-identity': identity,
    });
    if (answer === undefined) {
      if (Date.now() >= deadline) {
        throw refusalError(OWN_KEY_AWAY_CODE);
      }
      await pause(signal);
    }
  }
  const { own, off, key } = (answer ?? {}) as { own?: unknown; off?: unknown; key?: unknown };
  if (own === false) {
    if (!only && answered.includes(provider)) {
      throw refusalError(OWN_KEY_OFF_CODE);
    }
    return none();
  }
  if (own === true && !answered.includes(provider)) {
    answered.push(provider);
  }
  if (own === true && off === true) {
    throw refusalError(OWN_KEY_OFF_CODE);
  }
  if (own === true && typeof key === 'string' && key !== '') {
    return key;
  }
  throw refusalError(OWN_KEY_AWAY_CODE);
}

/** Where the refusal of a person's own key is marked on the model client's error. */
const MARK = 'veraOwnKey';

/** The code of a failed call on a person's own key, from the provider's status and words; undefined for any other failure. */
function classify(error: Record<string, unknown>): string | undefined {
  const response = error.response as { status?: unknown } | undefined;
  const status = [error.status, response?.status, error.statusCode].find(
    (value): value is number => typeof value === 'number',
  );
  if (status == null) {
    return undefined;
  }
  const body = error.error as
    | { message?: unknown; code?: unknown; type?: unknown; error?: Record<string, unknown> }
    | undefined;
  const said = [
    error.message,
    error.code,
    body?.message,
    body?.code,
    body?.type,
    body?.error?.message,
    body?.error?.type,
  ]
    .filter((part) => typeof part === 'string')
    .join(' ');
  /* Not "exceeded your current quota" alone: a per-minute limit says that too. */
  if (status === 402 || /credit balance|insufficient[_ ](quota|balance)/i.test(said)) {
    return OWN_KEY_NO_CREDIT_CODE;
  }
  if (
    status === 401 ||
    status === 403 ||
    /api[ _]key[ _](not[ _]valid|invalid)|invalid[ _]api[ _]key/i.test(said)
  ) {
    return OWN_KEY_REFUSED_CODE;
  }
  return undefined;
}

/** The callback of a model client that spends a person's own key: it marks a refusal of that key and drops the provider's words about it. */
export const ownKeyCallback = {
  name: 'vera-own-key',
  awaitHandlers: true,
  handleLLMError(error: unknown): void {
    if (error == null || typeof error !== 'object') {
      return;
    }
    const failed = error as Record<string, unknown>;
    const code = classify(failed);
    if (code == null) {
      return;
    }
    failed[MARK] = code;
    failed.message = OWN_KEY_REFUSALS[code];
    /* The stack was written with the provider's words when the error was made, and the body and cause carry them too. */
    failed.stack = OWN_KEY_REFUSALS[code];
    delete failed.error;
    delete failed.cause;
  },
};

/** The code of an error {@link ownKeyCallback} marked, else undefined. */
export function ownKeyRefusalCode(error: unknown): string | undefined {
  const code: unknown =
    error != null && typeof error === 'object' && MARK in error
      ? (error as Record<string, unknown>)[MARK]
      : undefined;
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(OWN_KEY_REFUSALS, code)
    ? code
    : undefined;
}

/** Asks again before each call of a client, so a key a person account removed in the middle of a turn pays for nothing more. */
function stillTheirs(spend: Parameters<typeof ownKeyFor>[0]) {
  const ask = async (): Promise<void> => {
    await ownKeyFor(spend);
  };
  return {
    name: 'vera-own-key-still',
    awaitHandlers: true,
    raiseError: true,
    handleChatModelStart: ask,
  };
}

/** Adds {@link ownKeyCallback} to a model client's options, and for a person account's call the check before each request. */
export function markOwnKey(
  llmConfig: object,
  spend?: { user?: Partial<IUser> | null; endpoint: string; model?: string },
): void {
  const options = llmConfig as { callbacks?: unknown[] };
  options.callbacks = [
    ...(options.callbacks ?? []),
    ownKeyCallback,
    ...(spend != null && spendsOwnKeyOnly(spend.user) ? [stillTheirs(spend)] : []),
  ];
}
