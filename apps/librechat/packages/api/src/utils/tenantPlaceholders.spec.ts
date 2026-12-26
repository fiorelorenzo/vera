import type { IUser } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { TenantPlaceholderResolver } from './tenantPlaceholders';
import {
  hasRuntimeUrlPlaceholders,
  requiresEphemeralUserConnection,
  requiresUserScopedConnection,
} from '~/mcp/utils';
import {
  TENANT_PLACEHOLDER_PATTERN,
  resolveTenantPlaceholders,
  setTenantPlaceholderResolver,
  tenantHeaderProvider,
  withTenantCall,
} from './tenantPlaceholders';
import { processMCPEnv } from './env';

const ada = { id: 'user-ada', email: 'ada@example.com' } as IUser;
const bob = { id: 'user-bob', email: 'bob@example.com' } as IUser;

let counter = 0;
/** Stands for the api's resolver: a value that names the audience and the person, and changes on every call. */
const resolver: TenantPlaceholderResolver = (value, user) =>
  value
    .replace(/\{\{VERA_IDENTITY:([a-z-]+)\}\}/g, (_m, aud: string) =>
      user?.id ? `signed(${aud},${user.id},${++counter})` : '',
    )
    .replace('{{VERA_USER_BANK}}', user?.id ? `bank-${user.id}` : '{{VERA_USER_BANK}}');

const dispatch: MCPOptions = {
  type: 'streamable-http',
  url: 'http://127.0.0.1:8101/mcp',
  headers: { 'x-vera-identity': '{{VERA_IDENTITY:dispatch}}' },
};

const memory: MCPOptions = {
  type: 'streamable-http',
  url: 'http://127.0.0.1:8888/mcp/{{VERA_USER_BANK}}/',
};

const plain: MCPOptions = {
  type: 'streamable-http',
  url: 'http://127.0.0.1:1/mcp',
  headers: { authorization: 'Bearer x' },
};

const headerOf = (options: MCPOptions, name = 'x-vera-identity'): string | undefined =>
  'headers' in options ? options.headers?.[name] : undefined;
const urlOf = (options: MCPOptions): string | undefined =>
  'url' in options ? options.url : undefined;

afterEach(() => {
  setTenantPlaceholderResolver(undefined);
  counter = 0;
});

describe('tenant placeholders in MCP configs', () => {
  it('gives the resolver the agent of the call in flight, to each call on its own', async () => {
    const seen: Array<string | undefined> = [];
    setTenantPlaceholderResolver((value, _user, context) => {
      seen.push(context?.agentId);
      return `${value}|${context?.agentId ?? 'none'}`;
    });
    const provider = tenantHeaderProvider(dispatch as { headers: Record<string, string> }, ada);
    expect(provider?.()['x-vera-identity']).toMatch(/\|none$/);
    const call = async (agentId: string, wait: number) =>
      withTenantCall({ agentId }, async () => {
        await new Promise((resolve) => setTimeout(resolve, wait));
        return provider?.()['x-vera-identity'];
      });
    const [a, b] = await Promise.all([call('agent_a', 20), call('agent_b', 1)]);
    expect(a).toMatch(/\|agent_a$/);
    expect(b).toMatch(/\|agent_b$/);
    expect(provider?.()['x-vera-identity']).toMatch(/\|none$/);
  });

  it('knows both placeholders and nothing else', () => {
    expect(TENANT_PLACEHOLDER_PATTERN.test('{{VERA_IDENTITY:escalation}}')).toBe(true);
    expect(TENANT_PLACEHOLDER_PATTERN.test('{{VERA_USER_BANK}}')).toBe(true);
    expect(TENANT_PLACEHOLDER_PATTERN.test('{{VERA_IDENTITY:}}')).toBe(false);
    expect(TENANT_PLACEHOLDER_PATTERN.test('{{VERA_USER_ID}}')).toBe(false);
    expect(TENANT_PLACEHOLDER_PATTERN.test('{{LIBRECHAT_USER_ID}}')).toBe(false);
  });

  it('fills a header for the user of the request and for nobody else', () => {
    setTenantPlaceholderResolver(resolver);
    expect(headerOf(processMCPEnv({ options: dispatch, user: ada }))).toBe(
      'signed(dispatch,user-ada,1)',
    );
    expect(headerOf(processMCPEnv({ options: dispatch, user: bob }))).toBe(
      'signed(dispatch,user-bob,2)',
    );
  });

  it('sends the call unidentified (an empty value) when there is no session user', () => {
    setTenantPlaceholderResolver(resolver);
    expect(headerOf(processMCPEnv({ options: dispatch }))).toBe('');
  });

  it('never takes the person from the request body or customUserVars', () => {
    setTenantPlaceholderResolver(resolver);
    const out = processMCPEnv({
      options: dispatch,
      user: ada,
      body: { conversationId: 'c1', parentMessageId: 'user-bob' },
      customUserVars: { 'VERA_IDENTITY:dispatch': 'user-bob' },
    });
    expect(headerOf(out)).toBe('signed(dispatch,user-ada,1)');
  });

  it('resolves the memory bank of the user in the URL, and leaves it literal when it cannot be named', () => {
    setTenantPlaceholderResolver(resolver);
    expect(urlOf(processMCPEnv({ options: memory, user: ada }))).toBe(
      'http://127.0.0.1:8888/mcp/bank-user-ada/',
    );
    const unnamed = urlOf(processMCPEnv({ options: memory }));
    expect(unnamed).toBe('http://127.0.0.1:8888/mcp/{{VERA_USER_BANK}}/');
    // so the runtime URL check refuses it rather than connect to a bank called `{{VERA_USER_BANK}}`
    expect(hasRuntimeUrlPlaceholders({ url: unnamed })).toBe(true);
    expect(hasRuntimeUrlPlaceholders({ url: 'http://127.0.0.1:8888/mcp/bank-user-ada/' })).toBe(
      false,
    );
  });

  it('is inert without a resolver: placeholders stay literal, as an unknown one always did', () => {
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ada)).toBe(
      '{{VERA_IDENTITY:dispatch}}',
    );
    expect(
      tenantHeaderProvider(dispatch as { headers: Record<string, string> }, ada),
    ).toBeUndefined();
  });

  it('leaves a config with no tenant placeholder untouched, resolver or not (a one-user installation)', () => {
    setTenantPlaceholderResolver(resolver);
    expect(processMCPEnv({ options: plain, user: ada })).toEqual(plain);
    expect(tenantHeaderProvider({ headers: { authorization: 'Bearer x' } }, ada)).toBeUndefined();
    expect(requiresUserScopedConnection({ url: 'http://127.0.0.1:1/mcp' })).toBe(false);
  });

  it('does not fill what a user wrote: a database server, a plugin, or a profile value', () => {
    setTenantPlaceholderResolver(resolver);
    const stored = { ...dispatch, dbId: 'db1' };
    expect(headerOf(processMCPEnv({ options: stored, user: ada }))).toBe(
      '{{VERA_IDENTITY:dispatch}}',
    );
    const plugin = { ...dispatch, source: 'plugin' };
    expect(headerOf(processMCPEnv({ options: plugin, user: ada }))).toBe(
      '{{VERA_IDENTITY:dispatch}}',
    );
    const named = { ...ada, name: '{{VERA_IDENTITY:dispatch}}' } as IUser;
    const viaName = processMCPEnv({
      options: { ...dispatch, headers: { 'x-name': '{{LIBRECHAT_USER_NAME}}' } },
      user: named,
    });
    expect(headerOf(viaName, 'x-name')).toBe('{{VERA_IDENTITY:dispatch}}');
  });

  it('makes the server user-scoped (never one shared connection) without making it request-scoped', () => {
    const dispatchConfig = {
      headers: { 'x-vera-identity': '{{VERA_IDENTITY:dispatch}}' },
    };
    expect(requiresUserScopedConnection(dispatchConfig)).toBe(true);
    expect(requiresUserScopedConnection({ url: urlOf(memory) })).toBe(true);
    expect(requiresEphemeralUserConnection(dispatchConfig)).toBe(false);
  });

  it('recomputes the headers on every call, keeping only the id, email and tenant of the user', () => {
    const seen: Array<Partial<IUser>> = [];
    setTenantPlaceholderResolver((value, user) => {
      seen.push(user ?? {});
      return resolver(value, user);
    });
    const withTokens = { ...ada, federatedTokens: { access_token: 'secret' } } as unknown as IUser;
    const provider = tenantHeaderProvider(
      { headers: { 'X-Vera-Identity': '{{VERA_IDENTITY:dispatch}}' } },
      withTokens,
    );
    expect(provider?.()).toEqual({ 'x-vera-identity': 'signed(dispatch,user-ada,1)' });
    expect(provider?.()).toEqual({ 'x-vera-identity': 'signed(dispatch,user-ada,2)' });
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual(['_id', 'email', 'id', 'tenantId']);
    expect(JSON.stringify(seen)).not.toContain('secret');
  });
});
