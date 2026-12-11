import { buildHostedAddRequest } from '~/components/TenantSettings/connectors/googleOps';
import {
  buildAddRequest,
  buildRemoveRequest,
  mountingFor,
} from '~/components/TenantSettings/connectors/ops';
import {
  buildPostgresRequest,
  emptyForm,
} from '~/components/TenantSettings/connectors/postgresOps';
import { buildEditRequest, sameActions } from '../ops';

const touchesVoices = (request: { ops: Array<{ path: Array<string | number> }> }) =>
  request.ops.some((op) => op.path[0] === 'voices');

const base = {
  title: 'Notes',
  name: 'notes',
  url: 'https://mcp.notes.example/mcp',
  auth: { kind: 'oauth' } as const,
  readTools: ['get_*'],
  revision: 'rev-3',
};

describe('adding a connector for a person', () => {
  it('carries no voice operation at all, and still adds the server and its key', () => {
    const request = buildAddRequest({
      ...base,
      auth: {
        kind: 'key',
        header: 'Authorization',
        scheme: 'Bearer',
        ref: 'CONN_NOTES_KEY',
        key: ' k ',
      },
      ...mountingFor(true, []),
    });
    expect(touchesVoices(request)).toBe(false);
    expect(request.ops.map((op) => [op.op, op.path[0]])).toEqual([
      ['set', 'credentials'],
      ['append', 'servers'],
    ]);
    expect(request.credentials).toEqual([{ ref: 'CONN_NOTES_KEY', action: 'set', value: 'k' }]);
    expect(request.expectedRevision).toBe('rev-3');
  });

  it('ignores a voice that was passed along: a personal request never names one', () => {
    const request = buildAddRequest({ ...base, ...mountingFor(true, [0, 1]) });
    expect(touchesVoices(request)).toBe(false);
  });

  it('keeps the Settings rule: a connector no voice mounts is refused before anything is built', () => {
    expect(() => buildAddRequest({ ...base, voices: [] })).toThrow(/at least one voice/);
    expect(() => buildAddRequest({ ...base, ...mountingFor(false, []) })).toThrow(
      /at least one voice/,
    );
    const request = buildAddRequest({ ...base, ...mountingFor(false, [1]) });
    expect(request.ops.at(-1)).toEqual({
      op: 'append',
      path: ['voices', 1, 'servers'],
      value: 'notes',
    });
  });
});

describe('adding a database or a Google account for a person', () => {
  const auth = {
    kind: 'database' as const,
    engine: 'postgres',
    launch: { command: 'node', script: 'pg.mjs', readOnlyFlag: '--read-only', env: 'PG_URL' },
    defaults: { port: 5432, sslmode: 'require', sshPort: 22, readOnly: true },
    sslModes: ['require'],
    readOnlyTools: ['execute_sql'],
    help: { en: [] },
  };
  const entry = { name: 'PostgreSQL', readTools: ['search_objects'], auth };
  const form = {
    ...emptyForm(auth),
    name: 'Sales',
    host: 'db.example.com',
    database: 'sales',
    user: 'ana',
    password: 'pw',
  };
  const postgres = {
    entry,
    form,
    name: 'sales',
    ref: 'CONN_SALES_CONNECTION',
    revision: 'rev-3',
  };

  it('sends no voice operation for a database, and Settings still refuses one that names none', () => {
    const personal = buildPostgresRequest({ ...postgres, ...mountingFor(true, []) });
    expect(touchesVoices(personal)).toBe(false);
    expect(personal.ops.map((op) => op.path[0])).toEqual(['credentials', 'servers']);
    expect(() => buildPostgresRequest({ ...postgres, ...mountingFor(false, []) })).toThrow(
      /at least one voice/,
    );
  });

  it('sends no voice operation for a Google account, and Settings still refuses one that names none', () => {
    const input = {
      name: 'gws-ana',
      label: 'Ana',
      email: 'ana@example.com',
      port: 3001,
      hosted: 'google-workspace',
      readTools: ['search_*'],
      revision: 'rev-3',
    };
    const personal = buildHostedAddRequest({ ...input, ...mountingFor(true, []) });
    expect(touchesVoices(personal)).toBe(false);
    expect(personal.ops.map((op) => op.path[0])).toEqual(['servers']);
    expect(() => buildHostedAddRequest({ ...input, ...mountingFor(false, []) })).toThrow(
      /at least one voice/,
    );
  });
});

describe('removing a connector of a person', () => {
  const config = {
    servers: [
      { name: 'memory', transport: { kind: 'stdio' } },
      {
        name: 'notes',
        transport: { kind: 'streamable-http', url: 'https://mcp.notes.example/mcp' },
        auth: { kind: 'header', header: 'Authorization', ref: 'CONN_NOTES_KEY', scheme: 'Bearer' },
      },
    ],
    voices: [],
    credentials: { CONN_NOTES_KEY: 'conn_notes_key.secret' },
  };

  it('works with no voices in the state: the server by its index, and its key', () => {
    const request = buildRemoveRequest(config, 'notes', 'rev-3', true);
    expect(request).toEqual({
      ops: [
        { op: 'unset', path: ['servers', 1] },
        { op: 'unset', path: ['credentials', 'CONN_NOTES_KEY'] },
      ],
      credentials: [{ ref: 'CONN_NOTES_KEY', action: 'remove' }],
      expectedRevision: 'rev-3',
    });
  });

  it('sends no voice operation in the personal mode even when the state lists voices', () => {
    const withVoices = { ...config, voices: [{ id: 'chat', servers: ['notes'] }] };
    expect(touchesVoices(buildRemoveRequest(withVoices, 'notes', 'rev-3', true))).toBe(false);
    expect(touchesVoices(buildRemoveRequest(withVoices, 'notes', 'rev-3'))).toBe(true);
  });
});

describe('the personal edit', () => {
  it('sends only the parts that changed, and never a voice place', () => {
    expect(buildEditRequest(2, 'notes', ['create_*'], null, 'rev-3').ops).toEqual([
      { op: 'set', path: ['servers', 2, 'approval', 'ask'], value: ['create_*'] },
    ]);
    const voices = buildEditRequest(2, 'notes', null, ['chat'], 'rev-3');
    expect(voices.ops).toEqual([{ op: 'set', path: ['mounts', 'notes'], value: ['chat'] }]);
    expect(touchesVoices(voices)).toBe(false);
  });

  it('tells a changed list from a reordered one', () => {
    expect(sameActions(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameActions(['a'], ['a', 'b'])).toBe(false);
    expect(sameActions([], [])).toBe(true);
  });
});
