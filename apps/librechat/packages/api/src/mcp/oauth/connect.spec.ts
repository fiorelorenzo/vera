/**
 * TENANT-ONLY. A server with `oauth.connect` signs in through the connect service: the head's side of that contract, against a double of
 * the service. The service itself is tested in the host's `src/services/connect/connect.test.mjs`.
 */
import { once } from 'events';
import { createServer } from 'http';
import { Keyv } from 'keyv';
import {
  MCPOptionsSchema,
  MCPServerUserInputSchema,
  type MCPOptions,
} from 'librechat-data-provider';
import type { AddressInfo } from 'net';
import type { MCPOAuthTokens } from './types';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from './handler';
import { MCPTokenRefreshUnavailableError } from './tokens';
import { setConnectSigner } from './connect';

interface Asked {
  path: string;
  identity?: string;
  body: Record<string, string>;
}

const asked: Asked[] = [];
/** What the next call answers instead of its success. */
let refusal: { status: number; error: string } | null = null;
let url = '';

const answers: Record<string, (body: Record<string, string>) => Record<string, unknown>> = {
  '/v1/start': () => ({ url: `${url}/start?state=c1.signed`, state: 'c1.signed' }),
  '/v1/token': (body) => ({
    access_token: `access-${body.grant_type}`,
    refresh_token: `vc1.tag.${body.grant_type}`,
    token_type: 'Bearer',
    expires_in: 3600,
  }),
  '/v1/revoke': () => ({ revoked: true }),
};

const service = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
  }
  const body = JSON.parse(text) as Record<string, string>;
  asked.push({ path: req.url ?? '', identity: req.headers['x-vera-identity'] as string, body });
  const refused = refusal;
  refusal = null;
  res.writeHead(refused?.status ?? 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(refused ? { error: refused.error } : answers[req.url ?? '']?.(body)));
});

let config: NonNullable<MCPOptions['oauth']>;

beforeAll(async () => {
  await once(service.listen(0, '127.0.0.1'), 'listening');
  url = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  config = {
    authorization_url: `${url}/start`,
    token_url: `${url}/v1/token`,
    revocation_endpoint: `${url}/v1/revoke`,
    client_id: 'vera-connect:slack',
    connect_url: url,
    connect_provider: 'slack',
    scope: 'read',
  };
  setConnectSigner(async (userId) => `signed-for-${userId}`);
  process.env.TENANT_CONNECT_URL = url;
});

afterAll(() => {
  delete process.env.TENANT_CONNECT_URL;
  setConnectSigner(null);
  service.close();
});

beforeEach(() => {
  asked.length = 0;
  refusal = null;
});

const SERVER_URL = 'https://mcp.example.com/mcp';

const start = () => MCPOAuthHandler.initiateOAuthFlow('slack', SERVER_URL, 'u1', {}, config);

const refresh = (refreshToken: string) =>
  MCPOAuthHandler.refreshOAuthTokens(
    refreshToken,
    {
      serverName: 'slack',
      userId: 'u1',
      serverUrl: SERVER_URL,
      clientInfo: { client_id: 'vera-connect:slack' },
      storedTokenEndpoint: config.token_url,
      storedServerUrl: SERVER_URL,
      clientSource: 'configured',
    },
    {},
    config,
  );

describe('a sign-in with Vera’s app', () => {
  it('starts at the service, takes its state, and trades the code there as the flow’s person', async () => {
    const { authorizationUrl, flowId, flowMetadata } = await start();
    const opened = new URL(authorizationUrl);
    expect(opened.origin + opened.pathname).toBe(`${url}/start`);
    expect(opened.searchParams.get('state')).toBe('c1.signed');
    expect(opened.searchParams.get('redirect_uri')).toBe(
      flowMetadata.clientInfo?.redirect_uris?.[0],
    );
    expect(flowMetadata.state).toBe('c1.signed');
    expect(flowMetadata.clientInfo?.client_secret).toBeUndefined();
    expect(asked[0]).toEqual({
      path: '/v1/start',
      identity: 'signed-for-u1',
      body: { provider: 'slack', server: 'slack', server_url: SERVER_URL, scope: 'read' },
    });

    const flowManager = new FlowStateManager<MCPOAuthTokens>(new Keyv(), { ttl: 30000, ci: true });
    await flowManager.initFlow(flowId, 'mcp_oauth', flowMetadata);
    const tokens = await MCPOAuthHandler.completeOAuthFlow(flowId, 'the-code', flowManager, {});

    expect(tokens.access_token).toBe('access-authorization_code');
    expect(tokens.refresh_token).toBe('vc1.tag.authorization_code');
    expect(asked[1]).toEqual({
      path: '/v1/token',
      identity: 'signed-for-u1',
      body: {
        grant_type: 'authorization_code',
        state: 'c1.signed',
        code: 'the-code',
        server_url: SERVER_URL,
      },
    });
  });

  it('renews and revokes through the service', async () => {
    const renewed = await refresh('vc1.tag.old');
    expect(renewed.access_token).toBe('access-refresh_token');
    expect(asked[0].body).toEqual({
      grant_type: 'refresh_token',
      provider: 'slack',
      refresh_token: 'vc1.tag.old',
      server_url: SERVER_URL,
    });

    await MCPOAuthHandler.revokeOAuthToken('slack', 'vc1.tag.old', 'refresh', {
      serverUrl: SERVER_URL,
      clientId: 'vera-connect:slack',
      clientSecret: '',
      revocationEndpoint: config.revocation_endpoint,
      connect: { url, provider: 'slack' },
      userId: 'u1',
    });
    expect(asked[1]).toEqual({
      path: '/v1/revoke',
      identity: 'signed-for-u1',
      body: { provider: 'slack', token: 'vc1.tag.old', token_type_hint: 'refresh_token' },
    });
  });

  it('passes on a provider’s refusal by its code, and an outage as one to retry', async () => {
    refusal = { status: 400, error: 'invalid_grant' };
    await expect(refresh('vc1.tag.old')).rejects.toThrow('invalid_grant');

    refusal = { status: 503, error: 'provider_unavailable' };
    await expect(refresh('vc1.tag.old')).rejects.toBeInstanceOf(MCPTokenRefreshUnavailableError);
  });

  it('asks only the operator’s service, whatever a configuration names', async () => {
    process.env.TENANT_CONNECT_URL = 'https://connect.example.com';
    try {
      await expect(start()).rejects.toThrow('not the operator');
      await expect(refresh('vc1.tag.old')).rejects.toThrow();
      expect(asked).toEqual([]);
    } finally {
      process.env.TENANT_CONNECT_URL = url;
    }
  });

  it('is configured by an administrator alone, and never with a client secret', () => {
    const server = { type: 'streamable-http', url: SERVER_URL, oauth: config };
    expect(MCPOptionsSchema.safeParse(server).success).toBe(true);
    expect(
      MCPOptionsSchema.safeParse({ ...server, oauth: { ...config, client_secret: 's' } }).success,
    ).toBe(false);
    expect(MCPServerUserInputSchema.safeParse(server).success).toBe(false);
  });
});
