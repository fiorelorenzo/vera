/**
 * TENANT-ONLY. One picture, on the first route that will make it. A route that does not allow this person one (no account, a limit,
 * a signed-out or refused key, a model it does not serve, nothing listening) passes to the next; anything else, a refused
 * description above all, ends there, so a description is never taken from one provider to the next to get past a refusal.
 */
import { GoogleAuth } from 'google-auth-library';
import { logger } from '@librechat/data-schemas';
import type { SubscriptionRoutes } from '~/utils/subscriptionPrefix';
import type { PictureRoute } from './routes';
import { accountPrefixes } from '~/utils/subscriptionPrefix';

export const PICTURE_SHAPES = ['square', 'landscape', 'portrait'] as const;
export const PICTURE_QUALITIES = ['low', 'medium', 'high'] as const;

export type PictureShape = (typeof PICTURE_SHAPES)[number];
export type PictureQuality = (typeof PICTURE_QUALITIES)[number];

export interface PictureRequest {
  prompt: string;
  shape: PictureShape;
  quality: PictureQuality;
}

export interface PicturePerson {
  uid: string;
  email: string;
}

export interface Picture {
  /** Base64 bytes. */
  data: string;
  mimeType: string;
  route: PictureRoute;
  /** What was asked for, in the provider's words: what the price of the picture is read from. */
  size: string;
  quality: PictureQuality;
}

export interface PictureDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  accounts?: SubscriptionRoutes;
  /** Whether the person is one of a route's `grants`; without it a granted key is spent by nobody. */
  maySpend?: (grants: readonly string[]) => boolean;
  /** The Vertex access token and project of the installation's service key. */
  vertexAccess?: (keyFile: string) => Promise<{ token: string; project: string }>;
}

/** No route made the picture; the message is for the model, and carries no key and no account prefix. */
export class PictureError extends Error {}

/** This route does not give this person a picture: the next one may. */
class RouteUnavailable extends Error {}

const TIMEOUT_MS = 180_000;
const MAX_REASON_CHARS = 300;
/** Answers that say the route is closed to this call, not that the description is refused. */
const CLOSED_STATUS: Readonly<Record<number, true>> = {
  401: true,
  403: true,
  404: true,
  429: true,
};
const CLOSED_TEXT = /auth_not_found|auth_unavailable|unknown provider for model/i;
const NOT_CONNECTED: Readonly<Record<string, true>> = {
  ECONNREFUSED: true,
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EHOSTUNREACH: true,
};

const OPENAI_SIZES: Readonly<Record<PictureShape, string>> = {
  square: '1024x1024',
  landscape: '1536x1024',
  portrait: '1024x1536',
};
const GEMINI_RATIOS: Readonly<Record<PictureShape, string>> = {
  square: '1:1',
  landscape: '3:2',
  portrait: '2:3',
};

type Body = Record<string, unknown>;

async function post(
  send: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: Body,
  signal: AbortSignal | undefined,
  redact: readonly string[],
): Promise<Body> {
  let response: Response;
  try {
    response = await send(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([
        AbortSignal.timeout(TIMEOUT_MS),
        ...(signal != null ? [signal] : []),
      ]),
    });
  } catch (error) {
    const code = String((error as { cause?: { code?: string } }).cause?.code);
    if (NOT_CONNECTED[code] === true) {
      throw new RouteUnavailable('nothing answers at its address');
    }
    throw new PictureError(`The provider did not answer: ${(error as Error).name}.`);
  }
  const text = await response.text();
  let parsed: Body | null = null;
  try {
    parsed = JSON.parse(text) as Body;
  } catch {
    parsed = null;
  }
  if (response.ok && parsed != null) {
    return parsed;
  }
  const said = (parsed?.error as { message?: unknown } | undefined)?.message;
  const reason = redact
    .reduce((words, secret) => words.split(secret).join(''), typeof said === 'string' ? said : '')
    .slice(0, MAX_REASON_CHARS);
  if (CLOSED_STATUS[response.status] === true || CLOSED_TEXT.test(text)) {
    throw new RouteUnavailable(`it answered ${response.status}`);
  }
  throw new PictureError(
    `The provider refused the picture (${response.status})${reason === '' ? '' : `: ${reason}`}`,
  );
}

type Made = Pick<Picture, 'data' | 'mimeType' | 'size'>;

function openAiPicture(answer: Body, size: string): Made {
  const data = (answer.data as Array<{ b64_json?: unknown }> | undefined)?.[0]?.b64_json;
  if (typeof data !== 'string' || data === '') {
    throw new PictureError('The provider answered with no picture.');
  }
  return { data, mimeType: 'image/png', size };
}

function geminiPicture(answer: Body, size: string): Made {
  const candidates = answer.candidates as
    | Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }>
    | undefined;
  const part = candidates?.[0]?.content?.parts?.find((each) => each.inlineData?.data != null);
  if (part?.inlineData?.data == null) {
    throw new PictureError(
      'The provider made no picture of this description: it may have refused it. Say so, or describe it differently.',
    );
  }
  return { data: part.inlineData.data, mimeType: part.inlineData.mimeType ?? 'image/png', size };
}

const geminiBody = (request: PictureRequest): Body => ({
  contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
  generationConfig: {
    responseModalities: ['IMAGE'],
    imageConfig: { aspectRatio: GEMINI_RATIOS[request.shape], imageSize: '1K' },
  },
});

const openAiBody = (model: string, request: PictureRequest): Body => ({
  model,
  prompt: request.prompt,
  size: OPENAI_SIZES[request.shape],
  quality: request.quality,
  n: 1,
});

const googleAccess: NonNullable<PictureDeps['vertexAccess']> = async (keyFile) => {
  const auth = new GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const [token, project] = await Promise.all([auth.getAccessToken(), auth.getProjectId()]);
  if (token == null) {
    throw new Error('no token');
  }
  return { token, project };
};

/** The person's plan: each account given to them, one after the other while the one before is closed to the call. */
async function onPlan(
  route: PictureRoute,
  request: PictureRequest,
  person: PicturePerson,
  deps: Required<PictureDeps>,
  signal: AbortSignal | undefined,
): Promise<Made> {
  const proxy = (deps.env.TENANT_SUBSCRIPTION_PROXY_URL ?? '').replace(/\/+$/, '');
  const key = deps.env.SUBSCRIPTION_PROXY_API_KEY ?? '';
  if (proxy === '' || key === '') {
    throw new RouteUnavailable('the subscription proxy is not configured');
  }
  const prefixes = await deps
    .accounts({ service: 'codex', model: route.model, ...person })
    .catch(() => null);
  if (prefixes == null || prefixes.length === 0) {
    throw new RouteUnavailable('no account of theirs serves it');
  }
  let closed: unknown;
  for (const prefix of prefixes) {
    try {
      const answer = await post(
        deps.fetch,
        `${proxy}/v1/images/generations`,
        { authorization: `Bearer ${key}` },
        openAiBody(`${prefix}/${route.model}`, request),
        signal,
        [`${prefix}/`, prefix, key],
      );
      return openAiPicture(answer, OPENAI_SIZES[request.shape]);
    } catch (error) {
      if (!(error instanceof RouteUnavailable)) {
        throw error;
      }
      closed = error;
    }
  }
  throw closed;
}

async function onRoute(
  route: PictureRoute,
  request: PictureRequest,
  person: PicturePerson,
  deps: Required<PictureDeps>,
  signal: AbortSignal | undefined,
): Promise<Made> {
  if (route.kind === 'subscription') {
    return onPlan(route, request, person, deps, signal);
  }
  if (route.kind === 'vertex') {
    const keyFile = deps.env.GOOGLE_SERVICE_KEY_FILE ?? '';
    if (keyFile === '') {
      throw new RouteUnavailable('the service key is not configured');
    }
    const { token, project } = await deps.vertexAccess(keyFile).catch(() => {
      throw new RouteUnavailable('the service key gave no token');
    });
    const location = route.location === 'eu' ? 'eu' : 'global';
    const host =
      location === 'eu' ? 'aiplatform.eu.rep.googleapis.com' : 'aiplatform.googleapis.com';
    const answer = await post(
      deps.fetch,
      `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${route.model}:generateContent`,
      { authorization: `Bearer ${token}` },
      geminiBody(request),
      signal,
      [token],
    );
    return geminiPicture(answer, '1K');
  }
  const key = deps.env[route.keyEnv ?? ''] ?? '';
  if (key === '') {
    throw new RouteUnavailable('its key is not configured');
  }
  if (route.kind === 'google') {
    const answer = await post(
      deps.fetch,
      `https://generativelanguage.googleapis.com/v1beta/models/${route.model}:generateContent`,
      { 'x-goog-api-key': key },
      geminiBody(request),
      signal,
      [key],
    );
    return geminiPicture(answer, '1K');
  }
  const answer = await post(
    deps.fetch,
    `${(route.baseURL ?? '').replace(/\/+$/, '')}/images/generations`,
    { authorization: `Bearer ${key}` },
    openAiBody(route.model, request),
    signal,
    [key],
  );
  return openAiPicture(answer, OPENAI_SIZES[request.shape]);
}

export async function generatePicture({
  routes,
  request,
  person,
  signal,
  deps = {},
}: {
  routes: readonly PictureRoute[];
  request: PictureRequest;
  person: PicturePerson;
  signal?: AbortSignal;
  deps?: PictureDeps;
}): Promise<Picture> {
  const given: Required<PictureDeps> = {
    fetch: deps.fetch ?? fetch,
    env: deps.env ?? process.env,
    accounts: deps.accounts ?? accountPrefixes,
    maySpend: deps.maySpend ?? (() => false),
    vertexAccess: deps.vertexAccess ?? googleAccess,
  };
  const closed: string[] = [];
  for (const route of routes) {
    try {
      if (route.grants != null && !given.maySpend(route.grants)) {
        throw new RouteUnavailable('its key is not granted to this person');
      }
      const made = await onRoute(route, request, person, given, signal);
      return { ...made, route, quality: request.quality };
    } catch (error) {
      if (!(error instanceof RouteUnavailable)) {
        throw error;
      }
      logger.info(`[pictures] ${route.providerId} (${route.kind}) passed: ${error.message}`);
      closed.push(`${route.label}: ${error.message}`);
    }
  }
  throw new PictureError(
    closed.length === 0
      ? 'This installation has no provider that makes pictures.'
      : `No provider could make the picture for this person. ${closed.join('; ')}.`,
  );
}
