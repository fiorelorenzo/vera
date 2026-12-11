/**
 * TENANT-ONLY. The per-person identity header on the wire (LOR-637).
 *
 * A signed identity lives about a minute and a user's streamable-http connection lives longer, so the connection asks
 * for the header again on every request (`MCPConnection.tenantHeaders`) instead of sending the value it was built with
 * or the one the last tool call installed. This drives a real `MCPConnection` against an in-process MCP server that
 * records the `x-assistant-identity` of every request it receives.
 */
import * as net from 'net';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import { setTenantPlaceholderResolver, tenantHeaderProvider } from '~/utils/tenantPlaceholders';
import { MCPConnection } from '~/mcp/connection';
import { processMCPEnv } from '~/utils/env';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/mcp/mcpConfig', () => ({
  mcpConfig: {
    CONNECTION_CHECK_TTL: 0,
    TOOLS_LIST_MAX_PAGES: 50,
    TOOLS_LIST_MAX_TOOLS: 1000,
    TOOLS_LIST_MAX_BYTES: 5 * 1024 * 1024,
    TOOLS_LIST_TIMEOUT_MS: 30000,
  },
}));

const HEADER = 'x-assistant-identity';
const ada = { id: 'user-ada', email: 'ada@example.com' } as IUser;
const bob = { id: 'user-bob', email: 'bob@example.com' } as IUser;

/** Signs nothing real: a value naming the person and a counter, so a stale value is visible. */
let minted = 0;
const mint = (value: string, user?: Partial<IUser>): string =>
  value.replace('{{ASSISTANT_IDENTITY:dispatch}}', user?.id ? `v1.${user.id}.${++minted}` : '');

interface Recorded {
  method: string;
  identity: string | undefined;
}

async function startServer(): Promise<{
  url: string;
  seen: Recorded[];
  close: () => Promise<void>;
}> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const seen: Recorded[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (req, res) => {
    const identity = req.headers[HEADER];
    seen.push({
      method: req.method ?? '',
      identity: Array.isArray(identity) ? identity.join(',') : identity,
    });
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? sessions.get(sid) : undefined;
    const isNew = !transport;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      await new McpServer({ name: 'tenant-test', version: '0.0.1' }).connect(transport);
    }
    await transport.handleRequest(req, res);
    if (isNew && transport.sessionId) {
      sessions.set(transport.sessionId, transport);
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    close: async () => {
      await Promise.all([...sessions.values()].map((t) => t.close().catch(() => undefined)));
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const connections: MCPConnection[] = [];
const open = async (url: string, user: IUser, withProvider = true): Promise<MCPConnection> => {
  const raw = {
    type: 'streamable-http' as const,
    url,
    headers: { [HEADER]: '{{ASSISTANT_IDENTITY:dispatch}}' },
  };
  const conn = new MCPConnection({
    serverName: `dispatch-${user.id}`,
    // what the factory builds a connection from: the config processed once, for this user, at connect time
    serverConfig: processMCPEnv({ options: raw, user }),
    useSSRFProtection: false,
    ...(withProvider && { tenantHeaders: tenantHeaderProvider(raw, user) }),
  });
  connections.push(conn);
  await conn.connect();
  return conn;
};

afterEach(async () => {
  for (const conn of connections.splice(0)) {
    (conn as unknown as { shouldStopReconnecting: boolean }).shouldStopReconnecting = true;
    conn.removeAllListeners();
    await conn.disconnect();
  }
  setTenantPlaceholderResolver(undefined);
  minted = 0;
});

describe('the identity header of a long-lived MCP connection', () => {
  it('is signed again for every request, outranking what the connection was built with and what a tool call installed', async () => {
    setTenantPlaceholderResolver(mint);
    const srv = await startServer();
    try {
      const conn = await open(srv.url, ada);
      const atConnect = srv.seen.map((r) => r.identity);
      expect(atConnect.length).toBeGreaterThan(0);
      expect(new Set(atConnect).size).toBe(atConnect.length);

      conn.setRequestHeaders({ [HEADER]: 'installed-by-an-earlier-tool-call' });
      const before = srv.seen.length;
      await conn.client.ping();
      await conn.client.ping();
      const pings = srv.seen
        .slice(before)
        .filter((r) => r.method === 'POST')
        .map((r) => r.identity);
      expect(pings).toHaveLength(2);
      for (const identity of pings) {
        expect(identity).toMatch(/^v1\.user-ada\.\d+$/);
      }
      expect(pings[0]).not.toBe(pings[1]);
      expect(srv.seen.some((r) => r.identity === 'installed-by-an-earlier-tool-call')).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('carries the person the connection was made for: two users, two connections, never each other', async () => {
    setTenantPlaceholderResolver(mint);
    const srv = await startServer();
    try {
      const forAda = await open(srv.url, ada);
      const forBob = await open(srv.url, bob);
      srv.seen.length = 0;
      await forAda.client.ping();
      await forBob.client.ping();
      await forAda.client.ping();
      const who = srv.seen.filter((r) => r.method === 'POST').map((r) => r.identity?.split('.')[1]);
      expect(who).toEqual(['user-ada', 'user-bob', 'user-ada']);
    } finally {
      await srv.close();
    }
  });

  it('sends no identity from a session without a user (the host refuses it), never another one', async () => {
    setTenantPlaceholderResolver(mint);
    const srv = await startServer();
    try {
      const conn = await open(srv.url, { id: '', email: '' } as IUser);
      srv.seen.length = 0;
      await conn.client.ping();
      const sent = srv.seen.filter((r) => r.method === 'POST').map((r) => r.identity);
      expect(sent).toEqual(['']);
    } finally {
      await srv.close();
    }
  });

  it('is untouched on a one-user installation: no resolver, no provider, the configured headers go out as they are', async () => {
    const srv = await startServer();
    try {
      const raw = {
        type: 'streamable-http' as const,
        url: srv.url,
        headers: { [HEADER]: 'fixed' },
      };
      const conn = new MCPConnection({
        serverName: 'plain',
        serverConfig: processMCPEnv({ options: raw, user: ada }),
        useSSRFProtection: false,
        tenantHeaders: tenantHeaderProvider(raw, ada),
      });
      connections.push(conn);
      await conn.connect();
      srv.seen.length = 0;
      await conn.client.ping();
      expect(srv.seen.filter((r) => r.method === 'POST').map((r) => r.identity)).toEqual(['fixed']);
    } finally {
      await srv.close();
    }
  });
});
