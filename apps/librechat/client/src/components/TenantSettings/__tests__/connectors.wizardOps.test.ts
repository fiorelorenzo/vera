import {
  CREDENTIAL_REF,
  SERVER_NAME,
  buildAddRequest,
  credentialRefFor,
  defaultVoiceIds,
  gateOf,
  hasGlobCharacter,
  isClientVoice,
  moveTool,
  readToolsOf,
  titleFromHost,
} from '../connectors/ops';
import type { NewAuth } from '../connectors/ops';
import type { ChangeRequest } from '../types';

/** What the service's `catalog.match` accepts (docs of LOR-772): these and no other fields on the server entry. */
const SERVER_FIELDS = [
  'name',
  'title',
  'transport',
  'auth',
  'chatMenu',
  'timeout',
  'identity',
  'approval',
  'writeTools',
  'gateUnclassified',
  'readTools',
];

const secret = (label: string) => `${label}-${'z'.repeat(24)}`;

const server = (request: ChangeRequest) =>
  request.ops.find((op) => op.path.length === 1 && op.path[0] === 'servers')?.value as Record<
    string,
    any
  >;

const base = {
  title: 'Linear',
  name: 'linear',
  url: 'https://mcp.linear.example/mcp',
  readTools: ['get_*', 'list_*', 'search_*'],
  voices: [0],
  revision: 'r9',
};

describe('the change a connector from the list sends', () => {
  it('is, for a key, exactly the server the service recognises as that entry, with the key as a CONN_ credential', () => {
    const key = secret('key');
    const request = buildAddRequest({
      ...base,
      auth: {
        kind: 'key',
        header: 'Authorization',
        scheme: 'Bearer',
        ref: credentialRefFor('linear', []),
        key,
      },
    });
    expect(server(request)).toEqual({
      name: 'linear',
      title: 'Linear',
      transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
      auth: {
        kind: 'header',
        header: 'Authorization',
        ref: 'CONN_LINEAR_KEY',
        scheme: 'Bearer',
      },
      chatMenu: false,
      timeout: 60000,
      identity: 'linear',
      approval: { ask: [], deny: [] },
      writeTools: [],
      gateUnclassified: true,
      readTools: ['get_*', 'list_*', 'search_*'],
    });
    expect(Object.keys(server(request)).every((field) => SERVER_FIELDS.includes(field))).toBe(true);
    expect(request.credentials).toEqual([{ ref: 'CONN_LINEAR_KEY', action: 'set', value: key }]);
    expect(request.ops).toContainEqual({
      op: 'set',
      path: ['credentials', 'CONN_LINEAR_KEY'],
      value: 'conn_linear_key.secret',
    });
    expect(request.ops).toContainEqual({
      op: 'append',
      path: ['voices', 0, 'servers'],
      value: 'linear',
    });
    expect(request.expectedRevision).toBe('r9');
  });

  it('is, for dynamic registration, a server with no credential at all', () => {
    const request = buildAddRequest({ ...base, auth: { kind: 'oauth' } });
    expect(server(request).auth).toEqual({ kind: 'oauth' });
    expect(request.credentials).toEqual([]);
    expect(request.ops.some((op) => op.path[0] === 'credentials')).toBe(false);
  });

  it('is, for an app the vendor registered, the OAuth addresses and the two CONN_ credential names, the values only in credentials', () => {
    const clientId = secret('id');
    const clientSecret = secret('secret');
    const auth: NewAuth = {
      kind: 'app',
      authorizationUrl: 'https://slack.example/oauth/authorize',
      tokenUrl: 'https://slack.example/api/oauth.token',
      scope: 'channels:read chat:write',
      clientIdRef: credentialRefFor('slack', [], 'CLIENT_ID'),
      clientSecretRef: credentialRefFor('slack', [], 'CLIENT_SECRET'),
      clientId,
      clientSecret,
    };
    const request = buildAddRequest({ ...base, name: 'slack', title: 'Slack', auth });
    expect(server(request).auth).toEqual({
      kind: 'oauth',
      authorizationUrl: 'https://slack.example/oauth/authorize',
      tokenUrl: 'https://slack.example/api/oauth.token',
      clientIdRef: 'CONN_SLACK_CLIENT_ID',
      clientSecretRef: 'CONN_SLACK_CLIENT_SECRET',
      scope: 'channels:read chat:write',
    });
    expect(request.credentials).toEqual([
      { ref: 'CONN_SLACK_CLIENT_ID', action: 'set', value: clientId },
      { ref: 'CONN_SLACK_CLIENT_SECRET', action: 'set', value: clientSecret },
    ]);
    // The values are in the credentials list and nowhere else of the request.
    const rest = JSON.stringify({ ...request, credentials: [] });
    expect(rest).not.toContain(clientId);
    expect(rest).not.toContain(clientSecret);
    for (const entry of request.credentials ?? []) expect(entry.ref).toMatch(CREDENTIAL_REF);
  });

  it('leaves the scope out when there is none, and takes the next free name for a credential that exists', () => {
    const request = buildAddRequest({
      ...base,
      auth: {
        kind: 'app',
        authorizationUrl: 'https://a.example/authorize',
        tokenUrl: 'https://a.example/token',
        clientIdRef: credentialRefFor('linear', ['CONN_LINEAR_CLIENT_ID'], 'CLIENT_ID'),
        clientSecretRef: credentialRefFor('linear', [], 'CLIENT_SECRET'),
        clientId: 'i',
        clientSecret: 's',
      },
    });
    expect(server(request).auth).not.toHaveProperty('scope');
    expect(server(request).auth.clientIdRef).toBe('CONN_LINEAR_CLIENT_ID_2');
  });

  it('is refused when no voice would mount it', () => {
    expect(() => buildAddRequest({ ...base, auth: { kind: 'oauth' }, voices: [] })).toThrow(
      /voice/,
    );
  });

  it('mounts it on voices and never touches a role', () => {
    const request = buildAddRequest({ ...base, auth: { kind: 'oauth' }, voices: [0, 3] });
    expect(request.ops.map((op) => op.path[0])).toEqual(['servers', 'voices', 'voices']);
    expect(request.ops.some((op) => op.path[0] === 'roles')).toBe(false);
  });

  it('names every generated credential in the pattern the service requires', () => {
    for (const name of ['linear', 'a-long-connector-name-that-keeps-going', 'x9']) {
      expect(name).toMatch(SERVER_NAME);
      for (const part of ['KEY', 'CLIENT_ID', 'CLIENT_SECRET'] as const) {
        expect(credentialRefFor(name, [], part)).toMatch(CREDENTIAL_REF);
      }
    }
  });
});

describe('what a custom connector runs freely', () => {
  const proposal = { list_things: 'free', get_thing: 'free', delete_thing: 'asks' } as const;

  it('writes exactly the names left on "Runs freely": a write tool is not in it, nor is one nobody classified', () => {
    const tools = ['list_things', 'get_thing', 'delete_thing', 'mystery_tool'];
    const free = tools.filter((name) => gateOf(name, proposal, { free: [], ask: [] }) === 'free');
    expect(free).toEqual(['list_things', 'get_thing']);
    const request = buildAddRequest({
      ...base,
      title: 'Things',
      name: 'things',
      auth: { kind: 'none' },
      readTools: readToolsOf(free),
    });
    expect(server(request).gateUnclassified).toBe(true);
    expect(server(request).readTools).toEqual(['list_things', 'get_thing']);
    expect(server(request).readTools).not.toContain('delete_thing');
    expect(server(request).readTools).not.toContain('mystery_tool');
  });

  it('follows what the person moved, in both directions, and keeps only the differences from the proposal', () => {
    let moved = { free: [] as string[], ask: [] as string[] };
    moved = moveTool('delete_thing', 'free', proposal, moved);
    moved = moveTool('get_thing', 'asks', proposal, moved);
    expect(moved).toEqual({ free: ['delete_thing'], ask: ['get_thing'] });
    expect(gateOf('delete_thing', proposal, moved)).toBe('free');
    expect(gateOf('get_thing', proposal, moved)).toBe('asks');
    // Putting a tool back where the service proposed it leaves no difference to remember.
    moved = moveTool('delete_thing', 'asks', proposal, moved);
    expect(moved).toEqual({ free: [], ask: ['get_thing'] });
  });

  it('never writes a tool whose name holds a pattern character, so it cannot name other tools: it stays on "Asks first"', () => {
    for (const name of ['get_*', 'list?', 'a[b]', 'x{1,2}', '!negated', 'f(x)', 'back\\slash']) {
      expect(hasGlobCharacter(name)).toBe(true);
      expect(gateOf(name, { [name]: 'free' }, { free: [name], ask: [] })).toBe('asks');
    }
    expect(readToolsOf(['get_a', 'get_*', 'list_b', 'get_a'])).toEqual(['get_a', 'list_b']);
    expect(hasGlobCharacter('get_issue-by.id')).toBe(false);
  });

  it('is an empty list, with the gate still on, when nothing runs freely', () => {
    const request = buildAddRequest({
      ...base,
      auth: { kind: 'none' },
      readTools: readToolsOf([]),
    });
    expect(server(request).readTools).toEqual([]);
    expect(server(request).gateUnclassified).toBe(true);
  });
});

describe('who a new connector is ticked for', () => {
  const servers = [{ name: 'memory' }, { name: 'docs' }];
  const voices = [
    { id: 'acme', servers: ['memory'], client: 'acme', softDefault: true },
    { id: 'chat', servers: ['memory', 'docs'] },
    { id: 'ops', servers: [] },
  ];

  it('knows a client voice by its own client field, whatever memory server it mounts', () => {
    expect(isClientVoice(voices[0], servers)).toBe(true);
    expect(isClientVoice(voices[1], servers)).toBe(false);
  });

  it('never pre-ticks a client voice, even the soft default: the next open voice is', () => {
    expect(defaultVoiceIds(voices, servers)).toEqual(['chat']);
  });

  it('pre-ticks the soft default voice, else the first', () => {
    expect(defaultVoiceIds([{ id: 'a' }, { id: 'b', softDefault: true }], [])).toEqual(['b']);
    expect(defaultVoiceIds([{ id: 'a' }, { id: 'b' }], [])).toEqual(['a']);
  });

  it('pre-ticks nothing when every voice is a client voice', () => {
    expect(defaultVoiceIds([voices[0]], servers)).toEqual([]);
  });
});

describe('a name proposed from an address', () => {
  it('is the service name in words', () => {
    expect(titleFromHost('mcp.example-tracker.com')).toBe('Example Tracker');
    expect(titleFromHost('mcp.linear.app')).toBe('Linear');
    expect(titleFromHost('tools.example.co.uk:8443')).toBe('Example');
  });
});
