import type { CredentialRow } from '../types';
import {
  CREDENTIAL_REF,
  SERVER_NAME,
  addressProblem,
  buildAddRequest,
  buildRemoveRequest,
  credentialRefFor,
  credentialRefOf,
  existingRefs,
  keyStatus,
  serverNameFor,
  slugOf,
  titleProblem,
  toolLabel,
  voiceIndexesUsing,
} from '../connectors/ops';

const row = (ref: string, set: boolean): CredentialRow => ({
  ref,
  set,
  updatedAt: null,
  source: null,
  editable: true,
  reason: null,
  usedBy: [],
});

describe('the server name a friendly name becomes', () => {
  it('is lowercase, hyphenated and inside the service pattern', () => {
    expect(slugOf('Sales CRM')).toBe('sales-crm');
    expect(slugOf("  Bob's   Docs  ")).toBe('bob-s-docs');
    expect(slugOf('Caffè Rossi')).toBe('caffe-rossi');
    for (const title of ['Sales CRM', 'Caffè Rossi', 'x'.repeat(80), '3CX phones']) {
      expect(serverNameFor(title, [])).toMatch(SERVER_NAME);
    }
  });

  it('starts with a letter and stops at forty characters without a trailing hyphen', () => {
    expect(slugOf('3CX phones')).toBe('c-3cx-phones');
    expect(slugOf('a'.repeat(39) + ' b')).toBe('a'.repeat(39));
    expect(slugOf('a'.repeat(39) + ' b').length).toBeLessThanOrEqual(40);
  });

  it('is empty when there are fewer than two usable characters', () => {
    expect(serverNameFor('', [])).toBe('');
    expect(serverNameFor('!!', [])).toBe('');
    expect(serverNameFor('a', [])).toBe('');
    expect(serverNameFor('日本語', [])).toBe('');
  });

  it('stays unique among the names already taken', () => {
    expect(serverNameFor('Sales CRM', ['sales-crm'])).toBe('sales-crm-2');
    expect(serverNameFor('Sales CRM', ['sales-crm', 'sales-crm-2'])).toBe('sales-crm-3');
    const long = 'a'.repeat(40);
    const next = serverNameFor(long, [long]);
    expect(next).toMatch(SERVER_NAME);
    expect(next.endsWith('-2')).toBe(true);
  });
});

describe('the friendly name check', () => {
  it('has nothing to say before anything is typed', () => {
    expect(titleProblem('')).toBe('empty');
    expect(titleProblem('   ')).toBe('empty');
  });

  it("follows the head's own rule for a server title", () => {
    expect(titleProblem('Sales list')).toBeNull();
    expect(titleProblem("Bob's list-2")).toBeNull();
    expect(titleProblem('Caffè')).toBeNull();
    expect(titleProblem('Sales_list')).toBe('chars');
    expect(titleProblem('Sales/list')).toBe('chars');
    expect(titleProblem('-Sales')).toBe('chars');
  });

  it('asks for at least two letters or digits it can file the connector under', () => {
    expect(titleProblem('A')).toBe('short');
    expect(titleProblem('日本語')).toBe('short');
  });
});

describe("the name a connector's key is stored under", () => {
  it('is generated in the shape the service accepts', () => {
    expect(credentialRefFor('sales-crm', [])).toBe('CONN_SALES_CRM_KEY');
    for (const name of ['sales-crm', 'c-3cx', 'a'.repeat(40), 'ab']) {
      expect(credentialRefFor(name, [])).toMatch(CREDENTIAL_REF);
    }
  });

  it('is unique against every key that exists', () => {
    expect(credentialRefFor('sales-crm', ['CONN_SALES_CRM_KEY'])).toBe('CONN_SALES_CRM_KEY_2');
    expect(credentialRefFor('sales-crm', ['CONN_SALES_CRM_KEY', 'CONN_SALES_CRM_KEY_2'])).toBe(
      'CONN_SALES_CRM_KEY_3',
    );
    const long = 'a'.repeat(40);
    const taken = [credentialRefFor(long, [])];
    const next = credentialRefFor(long, taken);
    expect(next).not.toBe(taken[0]);
    expect(next).toMatch(CREDENTIAL_REF);
  });

  it('reads existing names from the listed rows and from the configuration', () => {
    const rows = [row('A_KEY', true)];
    expect(
      existingRefs(rows, { credentials: { A_KEY: 'a.secret', B_KEY: 'b.secret' } }).sort(),
    ).toEqual(['A_KEY', 'B_KEY']);
  });
});

describe('the address check', () => {
  it('accepts a plain https address', () => {
    expect(addressProblem('https://crm.example.com')).toBeNull();
    expect(addressProblem('https://crm.example.com/mcp?x=1')).toBeNull();
    expect(addressProblem('  https://crm.example.com/mcp  ')).toBeNull();
  });

  it('has nothing to say before anything is typed', () => {
    expect(addressProblem('')).toBe('empty');
  });

  it('wants https and nothing else', () => {
    expect(addressProblem('http://crm.example.com')).toBe('scheme');
    expect(addressProblem('crm.example.com')).toBe('scheme');
    expect(addressProblem('ftp://crm.example.com')).toBe('scheme');
    expect(addressProblem('HTTPS://crm.example.com')).toBe('scheme');
  });

  it('refuses spaces', () => {
    expect(addressProblem('https://crm example.com')).toBe('space');
    expect(addressProblem('https://crm.example.com/a b')).toBe('space');
  });

  it('refuses a user name or password inside the address', () => {
    expect(addressProblem('https://user:pass@crm.example.com')).toBe('userinfo');
    expect(addressProblem('https://user@crm.example.com')).toBe('userinfo');
    expect(addressProblem('https://@crm.example.com')).toBe('userinfo');
  });

  it('refuses an address that does not parse', () => {
    expect(addressProblem('https://')).toBe('malformed');
    expect(addressProblem('https://:443')).toBe('malformed');
    expect(addressProblem('https://[nope')).toBe('malformed');
  });
});

const config = () => ({
  voices: [
    { id: 'main', softDefault: true, servers: ['pages', 'crm'] },
    { id: 'side', servers: ['crm', 'docs'] },
    { id: 'quiet', servers: ['pages'] },
  ],
  servers: [
    {
      name: 'pages',
      transport: { kind: 'streamable-http', url: 'http://127.0.0.1:1/mcp' },
      auth: { kind: 'none' },
    },
    {
      name: 'crm',
      transport: { kind: 'streamable-http', url: 'https://crm.example.com/mcp' },
      auth: { kind: 'header', header: 'Authorization', ref: 'CONN_CRM_KEY', scheme: 'Bearer' },
    },
    {
      name: 'docs',
      transport: { kind: 'streamable-http', url: 'https://docs.example.com/mcp' },
      auth: { kind: 'none' },
    },
  ],
  credentials: { CONN_CRM_KEY: 'conn_crm_key.secret', OTHER_KEY: 'other.secret' },
});

describe('the add request', () => {
  const base = {
    title: '  Sales   CRM ',
    name: 'sales-crm',
    url: ' https://sales.example.com/mcp ',
    auth: {
      kind: 'key' as const,
      header: 'Authorization',
      scheme: 'Bearer',
      ref: 'CONN_SALES_CRM_KEY',
      key: ' secret-value ',
    },
    readTools: ['get_deal'],
    voices: [0, 2],
    revision: 'r1',
  };

  it('sets the key entry, appends the server and mounts it on each chosen voice, with the key beside it', () => {
    expect(buildAddRequest(base)).toEqual({
      ops: [
        {
          op: 'set',
          path: ['credentials', 'CONN_SALES_CRM_KEY'],
          value: 'conn_sales_crm_key.secret',
        },
        {
          op: 'append',
          path: ['servers'],
          value: {
            name: 'sales-crm',
            title: 'Sales CRM',
            transport: { kind: 'streamable-http', url: 'https://sales.example.com/mcp' },
            auth: {
              kind: 'header',
              header: 'Authorization',
              ref: 'CONN_SALES_CRM_KEY',
              scheme: 'Bearer',
            },
            chatMenu: false,
            timeout: 60000,
            identity: 'sales-crm',
            approval: { ask: [], deny: [] },
            writeTools: [],
            gateUnclassified: true,
            readTools: ['get_deal'],
          },
        },
        { op: 'append', path: ['voices', 0, 'servers'], value: 'sales-crm' },
        { op: 'append', path: ['voices', 2, 'servers'], value: 'sales-crm' },
      ],
      credentials: [{ ref: 'CONN_SALES_CRM_KEY', action: 'set', value: 'secret-value' }],
      expectedRevision: 'r1',
    });
  });

  it('sends no key operation and no secret for a connector that needs none', () => {
    const request = buildAddRequest({ ...base, auth: { kind: 'none' }, voices: [1] });
    expect(request.credentials).toEqual([]);
    expect(request.ops.map((op) => op.path[0])).toEqual(['servers', 'voices']);
    expect(request.ops[0].value).toMatchObject({ auth: { kind: 'none' } });
    expect(JSON.stringify(request)).not.toContain('secret-value');
  });

  it('refuses a connector no voice mounts', () => {
    expect(() => buildAddRequest({ ...base, voices: [] })).toThrow(/voice/);
  });
});

describe('the remove request', () => {
  it('takes the connector off every voice that has it, then drops the server and its key in one change', () => {
    expect(buildRemoveRequest(config(), 'crm', 'r2')).toEqual({
      ops: [
        { op: 'set', path: ['voices', 0, 'servers'], value: ['pages'] },
        { op: 'set', path: ['voices', 1, 'servers'], value: ['docs'] },
        { op: 'unset', path: ['servers', 1] },
        { op: 'unset', path: ['credentials', 'CONN_CRM_KEY'] },
      ],
      credentials: [{ ref: 'CONN_CRM_KEY', action: 'remove' }],
      expectedRevision: 'r2',
    });
  });

  it('leaves a connector with no key without any key operation', () => {
    const request = buildRemoveRequest(config(), 'docs', 'r3');
    expect(request.credentials).toEqual([]);
    expect(request.ops).toEqual([
      { op: 'set', path: ['voices', 1, 'servers'], value: ['crm'] },
      { op: 'unset', path: ['servers', 2] },
    ]);
  });

  it('puts every voice change before the server so no index moves under a later operation', () => {
    const ops = buildRemoveRequest(config(), 'crm', 'r').ops;
    const server = ops.findIndex((op) => op.path[0] === 'servers');
    expect(ops.slice(0, server).every((op) => op.path[0] === 'voices')).toBe(true);
  });

  it('refuses nothing about the result, but cannot name a connector that is not there', () => {
    expect(() => buildRemoveRequest(config(), 'ghost', 'r')).toThrow(/ghost/);
  });
});

describe('what a row says', () => {
  it("reads the key status, the voices that use it and a tool's name in words", () => {
    const cfg = config();
    expect(credentialRefOf(cfg.servers[1])).toBe('CONN_CRM_KEY');
    expect(credentialRefOf(cfg.servers[2])).toBeNull();
    const rowOf = (set: boolean) => [row('CONN_CRM_KEY', set)];
    expect(keyStatus(cfg.servers[1], rowOf(true))).toBe('set');
    expect(keyStatus(cfg.servers[1], rowOf(false))).toBe('unset');
    expect(keyStatus(cfg.servers[1], [])).toBe('unset');
    expect(keyStatus(cfg.servers[2], rowOf(true))).toBe('none');
    expect(voiceIndexesUsing(cfg, 'crm')).toEqual([0, 1]);
    expect(voiceIndexesUsing(cfg, 'nobody')).toEqual([]);
    expect(toolLabel('create_issue')).toBe('Create issue');
    expect(toolLabel('list-all_things')).toBe('List all things');
  });
});
