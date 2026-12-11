import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConnectWizard } from '../connectors/ConnectWizard';
import type { SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockReinit = jest.fn();
const mockStatus = jest.fn();
const mockFlow = jest.fn();
const mockCancel = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
  dataService: {
    reinitializeMCPServer: (...args: unknown[]) => mockReinit(...args),
    getMCPServerConnectionStatus: (...args: unknown[]) => mockStatus(...args),
    getMCPOAuthStatus: (...args: unknown[]) => mockFlow(...args),
    cancelMCPOAuth: (...args: unknown[]) => mockCancel(...args),
  },
}));
const mockOpened: string[] = [];
jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  openInNewTab: (url: string) => mockOpened.push(url),
}));

const PASSWORD = 'p@ss"w$rd #1';
const PEM = '-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----';

const POSTGRES = {
  id: 'postgres',
  name: 'PostgreSQL',
  summary: { en: 'Look up the tables of a PostgreSQL database', it: 'Consulta le tabelle' },
  access: { en: 'it can list tables and run SQL', it: 'puo elencare le tabelle' },
  url: null,
  host: null,
  auth: {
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
    help: { en: ['Use a user made for this', 'Keep it reachable'] },
  },
  readTools: ['search_objects'],
  voices: 'chat',
  check: {
    tool: 'search_objects',
    arguments: { object_type: 'schema' },
    noun: { en: 'schemas', it: 'schemi' },
  },
  added: [] as string[],
};

const state = (over: Partial<SettingsState['config']> = {}): SettingsState => ({
  revision: 'rev-4',
  config: {
    voices: [{ id: 'chat', label: { en: 'Chat' }, softDefault: true, servers: [] }],
    servers: [],
    roles: [],
    credentials: {},
    ...over,
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'connectors.add_supported', 'credentials.write'],
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const setup = (search: string, current: SettingsState = state()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?area=connectors&${search}`]}>
        <Where />
        <ConnectWizard state={current} lang="en" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const catalog = (...entries: unknown[]) =>
  mockGet.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries });
    if (url.includes('/jobs/'))
      return Promise.resolve({ id: 'job-1', status: 'done', message: '' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });

const heading = () => screen.getByRole('heading', { level: 3 }).textContent;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));
const nextButton = () => screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement;

/** The answers of the head's check of a connection, and of the Settings service's change. */
const answers = (check: unknown) =>
  mockPost.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/postgres/test')) return Promise.resolve(check);
    return Promise.resolve({
      unchanged: false,
      revision: 'rev-5',
      job: { id: 'job-1', status: 'running' },
    });
  });
const checkCall = () =>
  mockPost.mock.calls.find((call) => String(call[0]).endsWith('/connectors/postgres/test'));
const changeCall = () =>
  mockPost.mock.calls.find((call) => String(call[0]).endsWith('/changes') || call[1]?.ops);

const fill = () => {
  type('Name', 'Staging');
  type('Host', 'db.example.com');
  type('Database', 'appdb');
  type('User', 'reader');
  type('Password', PASSWORD);
};

beforeEach(() => {
  jest.clearAllMocks();
  location = '';
});

describe('Choose', () => {
  it('offers PostgreSQL, and its card stays open once one is added, with how many there are', async () => {
    catalog({ ...POSTGRES, added: ['postgres'] });
    setup(
      'add=supported&step=choose',
      state({ servers: [{ name: 'postgres', transport: { kind: 'stdio' } }] }),
    );
    const card = (await screen.findByTestId('catalog-postgres')) as HTMLButtonElement;
    expect(within(card).getByText("You enter the database's details")).toBeTruthy();
    expect(within(card).getByText('Added')).toBeTruthy();
    expect(within(card).getByText('1 database added. Choose it to add another.')).toBeTruthy();
    expect(card.disabled).toBe(false);
    fireEvent.click(card);
    expect(location).toContain('catalog=postgres');
    expect(location).toContain('server=postgres-2');
  });
});

describe('Connect', () => {
  it('asks for the host, the port (5432), the database, the user, the password, the SSL mode and read only (on), and the tunnel only when it is turned on', async () => {
    catalog(POSTGRES);
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await waitFor(() => expect(heading()).toBe('Connect it'));
    expect(field('Port').value).toBe('5432');
    expect((screen.getByLabelText('Encryption (SSL mode)') as HTMLSelectElement).value).toBe(
      'require',
    );
    expect((screen.getByLabelText('Read only') as HTMLInputElement).checked).toBe(true);
    expect(field('Password').type).toBe('password');
    expect(screen.queryByLabelText('SSH host')).toBeNull();
    fireEvent.click(screen.getByLabelText('Reach it through an SSH tunnel'));
    expect(field('SSH host')).toBeTruthy();
    expect(field('SSH user')).toBeTruthy();
    expect(screen.getByLabelText('SSH private key')).toBeTruthy();
    expect(nextButton().disabled).toBe(true);
  });

  it('says what is wrong under a field once something is typed in it', async () => {
    catalog(POSTGRES);
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await screen.findByLabelText('Host');
    type('Host', 'db.example.com/x');
    expect(
      screen.getByText('A name or an address, with no spaces, slashes or other signs.'),
    ).toBeTruthy();
    type('Port', '70000');
    expect(screen.getByText('A number from 1 to 65535.')).toBeTruthy();
    type('Password', 'a${b');
    expect(screen.getByText(/cannot hold the characters/)).toBeTruthy();
  });

  it('proves the connection through the head before Next is possible, and takes the proof away when a field changes', async () => {
    catalog(POSTGRES);
    answers({ ok: true, tools: 2, call: { ok: true, count: 3 } });
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await screen.findByLabelText('Host');
    fill();
    expect(nextButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect(
      await screen.findByText('It works: the database answered, with 3 schemas.'),
    ).toBeTruthy();
    expect(nextButton().disabled).toBe(false);
    const [url, body] = checkCall() as [string, { connection: string; readOnly: boolean }];
    expect(url).toContain('/api/tenant/connectors/postgres/test');
    expect(body.readOnly).toBe(true);
    expect(JSON.parse(atob(body.connection))).toEqual({
      host: 'db.example.com',
      port: 5432,
      database: 'appdb',
      user: 'reader',
      password: PASSWORD,
      sslmode: 'require',
    });
    expect(decodeURIComponent(location)).not.toContain(PASSWORD);
    type('Database', 'other');
    expect(screen.queryByText(/It works/)).toBeNull();
    expect(nextButton().disabled).toBe(true);
  });

  it('says why a connection failed in words, and keeps Next off', async () => {
    catalog(POSTGRES);
    answers({ ok: false, code: 'auth', reason: 'The database refused that user or password.' });
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await screen.findByLabelText('Host');
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect(await screen.findByText('The database refused that user or password.')).toBeTruthy();
    expect(nextButton().disabled).toBe(true);
  });

  it('says it when the head refuses the person or is busy', async () => {
    catalog(POSTGRES);
    mockPost.mockRejectedValue({
      response: { status: 403, data: { ok: false, code: 'forbidden' } },
    });
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await screen.findByLabelText('Host');
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect(await screen.findByText('You may not add a connector from the list.')).toBeTruthy();
  });
});

describe('Add', () => {
  const toAdd = async () => {
    await screen.findByLabelText('Host');
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    await screen.findByText(/It works/);
    for (const to of ['Who uses it', 'Add it']) {
      next();
      await waitFor(() => expect(heading()).toBe(to));
    }
  };

  it('says what changes, including that it is read only, and sends the server with no secret in it and the connection only as a credential, then clears the password', async () => {
    catalog(POSTGRES);
    answers({ ok: true, tools: 2, call: { ok: true } });
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await toAdd();
    expect(
      screen.getByText('Adds the connector PostgreSQL: the database appdb on db.example.com.'),
    ).toBeTruthy();
    expect(screen.getByText(/These tools run freely: search_objects, execute_sql/)).toBeTruthy();
    expect(screen.getByText(/It is read only/)).toBeTruthy();
    expect(screen.getByText('The details are kept sealed and never shown again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changeCall()).toBeTruthy());
    const body = changeCall()?.[1];
    const server = body.ops.find((op: any) => op.path[0] === 'servers').value;
    expect(server).toEqual({
      name: 'postgres',
      title: 'PostgreSQL Staging',
      transport: {
        kind: 'stdio',
        command: 'node',
        args: ['/app/mcp/postgres-launch.mjs', '--read-only'],
        env: { POSTGRES_CONNECTION: 'CONN_POSTGRES_CONNECTION' },
      },
      auth: { kind: 'none' },
      chatMenu: false,
      timeout: 60000,
      identity: 'postgres',
      approval: { ask: [], deny: [] },
      writeTools: [],
      gateUnclassified: true,
      readTools: ['search_objects', 'execute_sql'],
    });
    expect(JSON.stringify(body.ops)).not.toContain(PASSWORD);
    expect(JSON.stringify(body.ops)).not.toContain('db.example.com');
    expect(body.ops).toContainEqual({
      op: 'set',
      path: ['credentials', 'CONN_POSTGRES_CONNECTION'],
      value: 'conn_postgres_connection.secret',
    });
    expect(body.ops).toContainEqual({
      op: 'append',
      path: ['voices', 0, 'servers'],
      value: 'postgres',
    });
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0]).toMatchObject({ ref: 'CONN_POSTGRES_CONNECTION', action: 'set' });
    expect(JSON.parse(atob(body.credentials[0].value)).password).toBe(PASSWORD);
    expect(body.expectedRevision).toBe('rev-4');
    await waitFor(() => expect(location).toContain('job=job-1'));
    expect(decodeURIComponent(location)).not.toContain(PASSWORD);
    expect(decodeURIComponent(location)).not.toContain('db.example.com');
  });

  it('a connector that is not read only asks first for execute_sql, and the tunnel and its key travel in the credential', async () => {
    catalog(POSTGRES);
    answers({ ok: true, tools: 2, call: { ok: true } });
    setup('add=supported&step=connect&catalog=postgres&server=postgres');
    await screen.findByLabelText('Host');
    fireEvent.click(screen.getByLabelText('Read only'));
    fireEvent.click(screen.getByLabelText('Reach it through an SSH tunnel'));
    type('SSH host', 'bastion.example.com');
    type('SSH user', 'tunnel');
    fireEvent.change(screen.getByLabelText('SSH private key'), { target: { value: PEM } });
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    await screen.findByText(/It works/);
    expect((checkCall()?.[1] as { readOnly: boolean }).readOnly).toBe(false);
    for (const to of ['Who uses it', 'Add it']) {
      next();
      await waitFor(() => expect(heading()).toBe(to));
    }
    expect(screen.getByText(/These tools run freely: search_objects\./)).toBeTruthy();
    expect(screen.getByText(/It is not read only/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changeCall()).toBeTruthy());
    const body = changeCall()?.[1];
    const server = body.ops.find((op: any) => op.path[0] === 'servers').value;
    expect(server.transport.args).toEqual(['/app/mcp/postgres-launch.mjs']);
    expect(server.readTools).toEqual(['search_objects']);
    const connection = JSON.parse(atob(body.credentials[0].value));
    expect(connection.ssh).toEqual({
      host: 'bastion.example.com',
      port: 22,
      user: 'tunnel',
      key: `${PEM}\n`,
    });
    expect(JSON.stringify(body.ops)).not.toContain('BEGIN');
  });

  it('a second database gets its own name and its own credential', async () => {
    catalog({ ...POSTGRES, added: ['postgres'] });
    answers({ ok: true, tools: 2, call: { ok: true } });
    const taken = state({
      servers: [{ name: 'postgres', transport: { kind: 'stdio' } }],
      credentials: { CONN_POSTGRES_CONNECTION: 'conn_postgres_connection.secret' },
    });
    setup('add=supported&step=connect&catalog=postgres&server=postgres-2', taken);
    await toAdd();
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }));
    await waitFor(() => expect(changeCall()).toBeTruthy());
    const body = changeCall()?.[1];
    expect(body.ops.find((op: any) => op.path[0] === 'servers').value.name).toBe('postgres-2');
    expect(body.credentials[0].ref).toBe('CONN_POSTGRES_2_CONNECTION');
  });
});

describe('Check', () => {
  it("makes the catalog's one read call on search_objects and words it from a count of schemas", async () => {
    catalog({ ...POSTGRES, added: ['postgres'] });
    mockPost.mockResolvedValue({
      ok: true,
      state: 'connected',
      tools: [],
      call: { ok: true, count: 3 },
    });
    const applied = state({
      servers: [
        {
          name: 'postgres',
          title: 'PostgreSQL Staging',
          transport: {
            kind: 'stdio',
            command: 'node',
            args: ['/app/mcp/postgres-launch.mjs'],
            env: { POSTGRES_CONNECTION: 'CONN_POSTGRES_CONNECTION' },
          },
          auth: { kind: 'none' },
        },
      ],
    });
    setup('add=supported&step=check&server=postgres', applied);
    await waitFor(() => expect(heading()).toBe('Does it work?'));
    expect(await screen.findByText('It works: your PostgreSQL has 3 schemas.')).toBeTruthy();
    const [url, body] = mockPost.mock.calls[0];
    expect(url).toContain('/api/tenant/connectors/postgres/check');
    expect(body).toEqual({ tool: 'search_objects', arguments: { object_type: 'schema' } });
  });
});
