import {
  buildPostgresRequest,
  connectionOf,
  emptyForm,
  encodeConnection,
  formProblems,
  formReady,
  newPostgresServer,
} from '../connectors/postgresOps';
import type { DatabaseAuth, PostgresForm } from '../connectors/postgresOps';
import { credentialRefFor, credentialRefOf, keyStatus } from '../connectors/ops';
import { connectorLogo, isDatabaseConnector, isHeadConnector } from '../labels';

const AUTH: DatabaseAuth = {
  kind: 'database',
  engine: 'postgres',
  launch: {
    command: 'node',
    script: '/app/mcp/postgres-launch.mjs',
    readOnlyFlag: '--read-only',
    env: 'POSTGRES_CONNECTION',
  },
  defaults: { port: 5432, sslmode: 'require', sshPort: 22, readOnly: true },
  sslModes: ['disable', 'require', 'verify-ca', 'verify-full'],
  readOnlyTools: ['execute_sql'],
  help: { en: [] },
};
const ENTRY = { name: 'PostgreSQL', readTools: ['search_objects'], auth: AUTH };
const PEM = '-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----';

const filled = (over: Partial<PostgresForm> = {}): PostgresForm => ({
  ...emptyForm(AUTH),
  name: 'Staging',
  host: 'db.example.com',
  database: 'app',
  user: 'reader',
  password: 'p@ss"w$rd #1',
  ...over,
});

describe('the form', () => {
  it('opens with the catalog defaults: port 5432, SSL required, read only, no tunnel', () => {
    expect(emptyForm(AUTH)).toMatchObject({
      port: '5432',
      sslmode: 'require',
      readOnly: true,
      tunnel: false,
      sshPort: '22',
    });
    expect(formReady(emptyForm(AUTH))).toBe(false);
    expect(formReady(filled())).toBe(true);
  });

  it('names what is wrong with each field, and judges the tunnel only when it is on', () => {
    expect(formProblems(emptyForm(AUTH))).toMatchObject({
      name: 'empty',
      host: 'empty',
      database: 'empty',
      user: 'empty',
      password: 'empty',
    });
    expect(formProblems(filled({ host: 'a b' })).host).toBe('host');
    expect(formProblems(filled({ port: '0' })).port).toBe('port');
    expect(formProblems(filled({ port: 'x' })).port).toBe('port');
    expect(formProblems(filled({ user: 'a\nb' })).user).toBe('text');
    expect(formProblems(filled({ password: 'a${HOME}' })).password).toBe('variable');
    expect(formProblems(filled({ name: 'a/b' })).name).toBe('name_chars');
    expect(formProblems(filled({ sshHost: '', sshKey: 'x' }))).toEqual({});
    const tunnel = formProblems(filled({ tunnel: true, sshKey: 'not a key' }));
    expect(tunnel).toMatchObject({ sshHost: 'empty', sshUser: 'empty', sshKey: 'key' });
    expect(
      formProblems(filled({ tunnel: true, sshHost: 'b.example.com', sshUser: 't', sshKey: PEM })),
    ).toEqual({});
  });
});

describe('the connection', () => {
  it('is JSON in base64 that survives a password with a quote, a dollar and a hash, and a key with line breaks', () => {
    const form = filled({
      tunnel: true,
      sshHost: 'b.example.com',
      sshUser: 't',
      sshKey: `${PEM}\r\n`,
    });
    const text = encodeConnection(form);
    expect(text).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(
      JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)))),
    ).toEqual(connectionOf(form));
    expect(connectionOf(form)).toEqual({
      host: 'db.example.com',
      port: 5432,
      database: 'app',
      user: 'reader',
      password: 'p@ss"w$rd #1',
      sslmode: 'require',
      ssh: { host: 'b.example.com', port: 22, user: 't', key: `${PEM}\n` },
    });
    expect(connectionOf(filled())).not.toHaveProperty('ssh');
  });

  it('keeps a non-ASCII password intact', () => {
    const text = encodeConnection(filled({ password: 'pässwörd' }));
    const json = new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));
    expect(JSON.parse(json).password).toBe('pässwörd');
  });
});

describe('the server and the change', () => {
  it('is the image launcher on one credential, with execute_sql free only when read only, and no secret in it', () => {
    const input = {
      name: 'postgres-staging',
      label: 'Staging',
      ref: 'CONN_POSTGRES_STAGING_CONNECTION',
    };
    const ro = newPostgresServer(ENTRY, { ...input, readOnly: true });
    expect(ro.transport).toEqual({
      kind: 'stdio',
      command: 'node',
      args: ['/app/mcp/postgres-launch.mjs', '--read-only'],
      env: { POSTGRES_CONNECTION: 'CONN_POSTGRES_STAGING_CONNECTION' },
    });
    expect(ro.readTools).toEqual(['search_objects', 'execute_sql']);
    expect(ro.title).toBe('PostgreSQL Staging');
    const rw = newPostgresServer(ENTRY, { ...input, readOnly: false });
    expect((rw.transport as { args: string[] }).args).toEqual(['/app/mcp/postgres-launch.mjs']);
    expect(rw.readTools).toEqual(['search_objects']);
    expect(newPostgresServer(ENTRY, { ...input, label: '  ', readOnly: false }).title).toBe(
      'PostgreSQL',
    );
  });

  it('is one change: the credential entry, the server, its mount on each voice, and the one value', () => {
    const request = buildPostgresRequest({
      entry: ENTRY,
      form: filled(),
      name: 'postgres',
      ref: 'CONN_POSTGRES_CONNECTION',
      voices: [0, 2],
      revision: 'r1',
    });
    expect(request.ops.map((op: any) => [op.op, op.path.join('.')])).toEqual([
      ['set', 'credentials.CONN_POSTGRES_CONNECTION'],
      ['append', 'servers'],
      ['append', 'voices.0.servers'],
      ['append', 'voices.2.servers'],
    ]);
    expect(request.credentials).toEqual([
      { ref: 'CONN_POSTGRES_CONNECTION', action: 'set', value: encodeConnection(filled()) },
    ]);
    expect(JSON.stringify(request.ops)).not.toContain('db.example.com');
    expect(request.expectedRevision).toBe('r1');
    expect(() =>
      buildPostgresRequest({
        entry: ENTRY,
        form: filled(),
        name: 'postgres',
        ref: 'CONN_X',
        voices: [],
        revision: 'r',
      }),
    ).toThrow();
  });
});

describe('how a saved database reads in the area', () => {
  const server = {
    name: 'postgres',
    transport: {
      kind: 'stdio',
      command: 'node',
      args: ['/app/mcp/postgres-launch.mjs'],
      env: { POSTGRES_CONNECTION: 'CONN_POSTGRES_CONNECTION' },
    },
    auth: { kind: 'none' },
  };
  const hand = {
    name: 'dbhub-x',
    transport: {
      kind: 'stdio',
      command: 'sh',
      args: ['-c', 'exec node dbhub'],
      env: { DSN: 'X_DSN' },
    },
  };

  it("is a connector of the person, with the catalog logo, whose credential is the connection; the hand-written one is the installation's", () => {
    expect(isDatabaseConnector(server)).toBe(true);
    expect(isHeadConnector(server)).toBe(true);
    expect(connectorLogo(server)).toEqual({ kind: 'catalog', id: 'postgres' });
    expect(credentialRefOf(server)).toBe('CONN_POSTGRES_CONNECTION');
    expect(keyStatus(server, [{ ref: 'CONN_POSTGRES_CONNECTION', set: true } as any])).toBe('set');
    expect(keyStatus(server, [])).toBe('unset');
    expect(isDatabaseConnector(hand)).toBe(false);
    expect(isHeadConnector(hand)).toBe(false);
    expect(credentialRefOf(hand)).toBeNull();
  });

  it('names its credential CONN_<NAME>_CONNECTION, and the next free one when taken', () => {
    expect(credentialRefFor('postgres', [], 'CONNECTION')).toBe('CONN_POSTGRES_CONNECTION');
    expect(credentialRefFor('postgres', ['CONN_POSTGRES_CONNECTION'], 'CONNECTION')).toBe(
      'CONN_POSTGRES_CONNECTION_2',
    );
  });
});
