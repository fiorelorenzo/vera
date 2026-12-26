/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A server whose `oauth.connect_url` is set signs people in with Vera's own app at the provider, held by the connect service
 * (docs/develop/servers/connect.md): the head has no client secret, the provider returns to the service, and the head asks the
 * service to trade the code, renew and revoke. Every call carries the signed identity of the person it is for, which names the
 * tenant. A server without `oauth.connect_url` never reaches anything here.
 */
import type { MCPOptions } from 'librechat-data-provider';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { MCPTokenRefreshUnavailableError } from './tokens';

/** Vera's app at one provider, and the connect service that holds it. */
export interface ConnectApp {
  url: string;
  provider: string;
}
/** The `x-vera-identity` value of one person for the connect service, or null where the head cannot sign one. */
export type ConnectSigner = (userId: string) => Promise<string | null>;

/** Longer than the service waits for a provider. */
const TIMEOUT_MS = 20_000;

let signer: ConnectSigner | null = null;

/**
 * The app a server's `oauth` block names, or undefined for one that signs in with its own client. The only address
 * taken is the operator's (`TENANT_CONNECT_URL`, written by the render): a configuration that reaches the head some
 * other way must not move a token, or a signed identity, to another.
 */
export function connectAppOf(oauth: MCPOptions['oauth']): ConnectApp | undefined {
  return oauth?.connect_url &&
    oauth.connect_provider &&
    oauth.connect_url === process.env.TENANT_CONNECT_URL
    ? { url: oauth.connect_url, provider: oauth.connect_provider }
    : undefined;
}

/** The head gives the signer at start: the key and the accounts live in the server, not in this package. */
export function setConnectSigner(next: ConnectSigner | null): void {
  signer = next;
}

async function ask(
  connect: ConnectApp,
  userId: string | undefined,
  path: string,
  body: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<{ status: number; ok: boolean; data: Record<string, unknown> }> {
  const identity = userId ? await signer?.(userId) : null;
  if (!identity) {
    throw new Error('No signed identity to call the connect service with');
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(`${connect.url.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vera-identity': identity },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, ok: response.ok && data !== null, data: data ?? {} };
}

/** The service's short code for a refusal: never text of a provider's. */
const codeOf = (data: Record<string, unknown>): string =>
  typeof data.error === 'string' && /^[a-z0-9_.-]{1,64}$/.test(data.error)
    ? data.error
    : 'no_reason';

export async function startConnectSignIn(
  connect: ConnectApp,
  userId: string,
  { server, serverUrl, scope }: { server: string; serverUrl: string; scope?: string },
): Promise<{ url: string; state: string }> {
  const { ok, status, data } = await ask(connect, userId, '/v1/start', {
    provider: connect.provider,
    server,
    server_url: serverUrl,
    scope,
  });
  if (!ok || typeof data.url !== 'string' || typeof data.state !== 'string') {
    throw new Error(`The connect service refused to start a sign-in: ${status} ${codeOf(data)}`);
  }
  return { url: data.url, state: data.state };
}

export async function exchangeThroughConnect(
  connect: ConnectApp,
  userId: string,
  { state, code, serverUrl }: { state: string; code: string; serverUrl: string },
): Promise<OAuthTokens> {
  const { ok, status, data } = await ask(connect, userId, '/v1/token', {
    grant_type: 'authorization_code',
    state,
    code,
    server_url: serverUrl,
  });
  if (!ok || typeof data.access_token !== 'string') {
    throw new Error(`Token exchange failed: ${status} ${codeOf(data)}`);
  }
  return data as OAuthTokens;
}

/** A refusal names the provider's code (`invalid_grant` sends the person to sign in again); an outage is retried later. */
export async function refreshThroughConnect(
  connect: ConnectApp,
  userId: string | undefined,
  {
    serverName,
    serverUrl,
    refreshToken,
  }: { serverName: string; serverUrl?: string; refreshToken: string },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { ok, status, data } = await ask(
    connect,
    userId,
    '/v1/token',
    {
      grant_type: 'refresh_token',
      provider: connect.provider,
      refresh_token: refreshToken,
      server_url: serverUrl,
    },
    signal,
  );
  if (status === 408 || status === 429 || status >= 500) {
    throw new MCPTokenRefreshUnavailableError(
      serverName,
      new Error(`Token refresh temporarily unavailable (HTTP ${status})`),
    );
  }
  if (!ok || typeof data.access_token !== 'string') {
    throw new Error(`Token refresh failed: ${status} ${codeOf(data)}`);
  }
  return data;
}

export async function revokeThroughConnect(
  connect: ConnectApp,
  userId: string | undefined,
  { token, tokenType }: { token: string; tokenType: 'refresh' | 'access' },
): Promise<void> {
  const { ok, status } = await ask(connect, userId, '/v1/revoke', {
    provider: connect.provider,
    token,
    token_type_hint: tokenType === 'refresh' ? 'refresh_token' : 'access_token',
  });
  if (!ok) {
    throw new Error(`Token revocation failed: HTTP ${status}`);
  }
}
