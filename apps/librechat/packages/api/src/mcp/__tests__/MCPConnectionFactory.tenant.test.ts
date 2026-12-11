/**
 * TENANT-ONLY (LOR-637). The factory hands every connection it builds the headers to recompute per request, for the
 * person the connection is for, and only for a trusted config that carries a tenant placeholder.
 */
import type { IUser } from '@librechat/data-schemas';
import type * as t from '~/mcp/types';
import { setTenantPlaceholderResolver } from '~/utils/tenantPlaceholders';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';

jest.mock('~/mcp/connection');
jest.mock('~/mcp/oauth');
jest.mock('~/utils', () => {
  const { isEnabled } = jest.requireActual('~/utils/common');
  const { math } = jest.requireActual('~/utils/math');
  return { isEnabled, math, processMCPEnv: jest.fn((params) => params.options) };
});
jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  getTenantId: jest.fn(),
  tenantStorage: { getStore: jest.fn() },
}));

class Inspectable extends MCPConnectionFactory {
  public constructor(basic: t.BasicConnectionOptions, options?: t.UserConnectionContext) {
    super(basic, options);
  }

  public headersProvider(): (() => Record<string, string>) | undefined {
    return this.tenantHeaders;
  }
}

const ada = { id: 'user-ada', email: 'ada@example.com' } as IUser;
const bob = { id: 'user-bob', email: 'bob@example.com' } as IUser;

const config = (extra: Record<string, unknown> = {}): t.MCPOptions =>
  ({
    type: 'streamable-http',
    url: 'http://127.0.0.1:8101/mcp',
    headers: { 'x-assistant-identity': '{{ASSISTANT_IDENTITY:dispatch}}' },
    ...extra,
  }) as t.MCPOptions;

const provider = (
  serverConfig: t.MCPOptions,
  user: IUser,
  basic: Partial<t.BasicConnectionOptions> = {},
) =>
  new Inspectable({ serverName: 'dispatch', serverConfig, ...basic }, {
    user,
  } as t.UserConnectionContext).headersProvider();

let minted = 0;

beforeEach(() => {
  minted = 0;
  setTenantPlaceholderResolver((value, user) =>
    value.replace('{{ASSISTANT_IDENTITY:dispatch}}', `signed(${user?.id},${++minted})`),
  );
});

afterEach(() => setTenantPlaceholderResolver(undefined));

describe('MCPConnectionFactory tenant headers', () => {
  it('builds a provider for the person of the connection, signed anew on every call', () => {
    const forAda = new Inspectable({ serverName: 'dispatch', serverConfig: config() }, {
      user: ada,
    } as t.UserConnectionContext).headersProvider();
    const forBob = new Inspectable({ serverName: 'dispatch', serverConfig: config() }, {
      user: bob,
    } as t.UserConnectionContext).headersProvider();

    expect(forAda?.()).toEqual({ 'x-assistant-identity': 'signed(user-ada,1)' });
    expect(forBob?.()).toEqual({ 'x-assistant-identity': 'signed(user-bob,2)' });
    expect(forAda?.()).toEqual({ 'x-assistant-identity': 'signed(user-ada,3)' });
  });

  it('builds none for a config without a tenant placeholder', () => {
    const plain = config({ headers: { authorization: 'Bearer x' } });
    expect(provider(plain, ada)).toBeUndefined();
  });

  it('builds none for a server a user wrote (database), a plugin, or a config already processed', () => {
    expect(provider(config({ dbId: 'db1' }), ada)).toBeUndefined();
    expect(provider(config(), ada, { dbSourced: true })).toBeUndefined();
    expect(provider(config({ source: 'plugin' }), ada)).toBeUndefined();
    expect(provider(config(), ada, { skipEnvProcessing: true })).toBeUndefined();
  });

  it('builds none without a registered resolver (a one-user installation)', () => {
    setTenantPlaceholderResolver(undefined);
    expect(provider(config(), ada)).toBeUndefined();
  });
});
