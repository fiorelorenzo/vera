/**
 * Agents of a person's own on the Agents page: the list, the sheet by hand with none, forty and a lost service, what it keeps
 * through a refusal and a reload, the words it says for what the head refuses or does not offer, and nothing at all asked
 * with the switch off.
 */
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import type { ConnectorOption, OwnAgent } from '~/data-provider';
import AgentsView from '../AgentsView';

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
const mockToast = jest.fn();
let mockOn = true;
let mockPhone = false;
const ID = 'b'.repeat(24);

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: {
    get: (url: string) => mockGet(url),
    post: (url: string, body: object) => mockPost(url, body),
    put: (url: string, body: object) => mockPut(url, body),
    delete: (url: string) => mockDelete(url),
  },
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Vera'),
  ...jest.requireActual('~/data-provider/OwnAgents'),
  useGetStartupConfig: () => ({
    data: {
      ...(mockOn ? { ownAgents: true } : {}),
      appTitle: 'Acme',
      modelSpecs: {
        list: [
          { name: 'vera', label: 'Assistant', softDefault: true, preset: { agent_id: 'a_vera' } },
          { name: 'ops', label: 'Operations', preset: { agent_id: 'a_ops' } },
        ],
      },
    },
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
  useMediaQuery: () => mockPhone,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    [key, ...Object.values(values ?? {})].join(' '),
  useAuthContext: () => ({ user: { id: 'u1' } }),
}));
jest.mock('~/components/Face', () => ({
  Face: () => null,
  VoiceAvatar: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</>,
  useFaceConfig: () => undefined,
}));
jest.mock('~/components/Logo', () => ({ Logo: () => null, initialsOf: () => 'XX' }));
jest.mock('~/components/Teams/TeamsNearby', () => ({ __esModule: true, default: () => null }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));

const connector = (server: string, extra: object = {}): ConnectorOption => ({
  server,
  label: server.toUpperCase(),
  logo: '',
  mine: false,
  levels: ['read', 'prepare', 'write'],
  missing: {},
  ...extra,
});

const record = (extra: object = {}): OwnAgent => ({
  id: ID,
  updatedAt: '2026-01-01T00:00:00.000Z',
  name: 'Ledger',
  description: 'Keeps the books.',
  look: {},
  answer: {},
  instructions: 'Read the invoices.',
  model: null,
  connectors: [],
  ...extra,
});

let server: { agents: OwnAgent[]; connectors: ConnectorOption[] };

/** The head: one draft, published by a save. */
function head() {
  let draft: Record<string, unknown> = {};
  mockGet.mockImplementation(async (url: string) => {
    if (url.endsWith('/tenant/vera')) {
      return { agentId: 'a_vera', look: null, answer: {}, off: [], services: [] };
    }
    if (url.endsWith('/options')) {
      return {
        connectors: server.connectors,
        limits: {
          agents: 20,
          connectors: 30,
          name: 40,
          description: 160,
          instructions: 8000,
        },
      };
    }
    return JSON.parse(JSON.stringify({ agents: server.agents }));
  });
  mockPost.mockImplementation(async (url: string, body: Record<string, string>) => {
    if (url.endsWith('/draft/save')) {
      const agent = record({ ...draft, updatedAt: '2026-02-02T00:00:00.000Z' });
      server.agents = [agent];
      return { agent, dropped: [] };
    }
    if (body.from) {
      return { draft: record({ name: 'Ledger 2' }), dropped: [] };
    }
    draft = {};
    return { draft, dropped: [] };
  });
  mockPut.mockImplementation(async (_url: string, body: Record<string, unknown>) => {
    draft = body;
    return { draft, dropped: [] };
  });
  mockDelete.mockImplementation(async () => {
    server.agents = [];
    return { ok: true };
  });
}

const refused = (code: string) => Promise.reject({ response: { data: { code } } });

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  mockOn = true;
  mockPhone = false;
  server = { agents: [], connectors: [] };
  head();
});

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}

function open(path = '/agents') {
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  const view = render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agents/:voiceId?" element={<AgentsView />} />
            <Route path="/c/new" element={null} />
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { ...view, invalidate };
}

const sheet = () => screen.findByTestId('own-agent-sheet');
const nameField = () => screen.getByRole('textbox', { name: 'com_own_agents_name' });
const where = () => screen.getByTestId('where').textContent;
const create = () => screen.getByRole('button', { name: 'com_own_agents_create' });
const levelOf = (label: string) =>
  screen.getByRole('combobox', { name: `com_own_agents_level_for ${label}` });
/** The entry of an open level menu whose name is `key`; its line under it is another key. */
const entry = async (key: string) =>
  (await screen.findByText(key)).closest('[role="option"]') as HTMLElement;
const choose = async (trigger: HTMLElement, option: string) => {
  fireEvent.click(trigger);
  fireEvent.click(await entry(option));
};
/** An entry of the header's menu. */
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};

it('asks nothing of own agents and offers none with the switch off', async () => {
  mockOn = false;
  open('/agents/new');
  await screen.findByTestId('vera-sheet');
  expect(screen.queryByRole('link', { name: /com_own_agents_new/ })).toBeNull();
  expect(screen.queryByTestId('own-agent-sheet')).toBeNull();
  expect(mockGet.mock.calls.map(([url]) => url)).toEqual([
    expect.stringMatching(/\/api\/tenant\/vera$/),
  ]);
});

it('lists the first agent, then their own with what each lost, the way to a new one, then the others', async () => {
  server.agents = [
    record({ lost: [{ server: 'crm', label: 'Sales CRM', notice: 'Sales CRM is gone.' }] }),
  ];
  open();
  const list = await screen.findByRole('navigation', { name: 'com_vera_list_label' });
  await waitFor(() =>
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual([
      'XXAssistant',
      'XXLedgercom_own_agents_lost_row Sales CRM',
      'com_own_agents_new',
      'XXOperations',
    ]),
  );
});

it('starts a new sheet with nothing chosen and asks for a name before anything is sent', async () => {
  open('/agents/new');
  await sheet();
  await screen.findByText('com_own_agents_tools_none');
  expect(screen.getByTestId('agent-model')).toHaveTextContent('com_own_agents_model_auto');
  expect(screen.getByTestId('agent-answer-length')).toHaveTextContent('com_own_agents_length_auto');
  expect(screen.getByTestId('agent-answer-tone')).toHaveTextContent('com_own_agents_tone_auto');
  expect(nameField()).toHaveValue('');

  fireEvent.click(create());
  expect(nameField()).toHaveAccessibleDescription('com_own_agents_err_name_required 0');
  expect(nameField()).toHaveAttribute('aria-invalid', 'true');
  expect(nameField()).toHaveFocus();
  expect(mockPost).not.toHaveBeenCalled();
});

it('keeps what was typed through a refusal and a reload, and says the refusal by its field', async () => {
  const first = open('/agents/new');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  mockPost.mockImplementation(async (url: string) =>
    url.endsWith('/draft/save') ? refused('name_taken') : { draft: {}, dropped: [] },
  );
  fireEvent.click(create());
  await waitFor(() =>
    expect(nameField()).toHaveAccessibleDescription('com_own_agents_err_name_taken 0'),
  );
  expect(nameField()).toHaveFocus();
  expect(nameField()).toHaveValue('Ledger');

  first.unmount();
  open('/agents/new');
  await sheet();
  expect(nameField()).toHaveValue('Ledger');
  await press('com_own_agents_discard');
  expect(nameField()).toHaveValue('');
  expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).toBeNull();
});

it.each([
  ['agent_limit', 'com_own_agents_err_agent_limit 20'],
  ['not_ready', 'com_own_agents_err_not_ready 0'],
  ['something_new', 'com_own_agents_err_save 0'],
])('says a refused save (%s) in words, never the code', async (code, words) => {
  open('/agents/new');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  mockPost.mockImplementation(async (url: string) =>
    url.endsWith('/draft/save') ? refused(code) : { draft: {}, dropped: [] },
  );
  fireEvent.click(create());
  expect((await screen.findByRole('alert')).textContent).toBe(words);
});

it('lists forty services off, each level explained in its menu and why one is not there', async () => {
  server.connectors = [
    connector('crm', {
      mine: true,
      levels: ['read', 'write'],
      missing: { prepare: 'same_as_read' },
    }),
    connector('web', { levels: ['write'], missing: { read: 'browser', prepare: 'browser' } }),
    connector('odd', {
      levels: [],
      missing: { read: 'new_code', prepare: 'new_code', write: 'new_code' },
    }),
    ...Array.from({ length: 37 }, (_, n) => connector(`s${n}`)),
  ];
  open('/agents/new');
  await sheet();
  await screen.findByText('CRM');
  /* Every one has its menu, and starts off. */
  const controls = screen.getAllByRole('combobox', { name: /com_own_agents_level_for/ });
  expect(controls).toHaveLength(40);
  expect(controls.every((control) => control.textContent === 'com_own_agents_level_off')).toBe(
    true,
  );
  const row = (server: string) =>
    document.querySelector<HTMLElement>(`[data-server="${server}"]`) as HTMLElement;
  expect(row('crm')).toHaveTextContent('com_own_agents_whose_mine');
  expect(row('web')).toHaveTextContent('com_own_agents_whose_shared');
  /* Closed, a row says no more than the level chosen. */
  expect(row('web')).not.toHaveTextContent('com_own_agents_why_browser');

  fireEvent.click(levelOf('CRM'));
  expect(await entry('com_own_agents_level_read')).toHaveTextContent(
    'com_own_agents_level_read_text',
  );
  const refusedLevel = await entry('com_own_agents_level_prepare');
  expect(refusedLevel).toHaveAttribute('aria-disabled', 'true');
  expect(refusedLevel).toHaveTextContent('com_own_agents_why_same_as_read');
  expect(refusedLevel).not.toHaveTextContent('com_own_agents_level_prepare_text');
  fireEvent.click(refusedLevel);
  expect(levelOf('CRM')).toHaveTextContent('com_own_agents_level_off');
  fireEvent.click(await entry('com_own_agents_level_write'));
  expect(levelOf('CRM')).toHaveTextContent('com_own_agents_level_write');

  /* A reason with no words is a plain "not available", never the code. */
  fireEvent.click(levelOf('ODD'));
  const odd = await entry('com_own_agents_level_read');
  expect(odd).toHaveAttribute('aria-disabled', 'true');
  expect(odd).toHaveTextContent('com_own_agents_unavailable');
  expect(screen.queryByText('new_code')).toBeNull();
});

it('saves what was chosen, says it can be talked to now and starts that chat', async () => {
  server.connectors = [connector('crm'), connector('wiki')];
  const { invalidate } = open('/agents/new');
  await sheet();
  await screen.findByText('CRM');
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  await choose(levelOf('CRM'), 'com_own_agents_level_prepare');
  fireEvent.submit(await sheet());

  await waitFor(() => expect(where()).toBe(`/agents/own-${ID}`));
  expect(mockPut.mock.calls[0][1]).toEqual({
    name: 'Ledger',
    description: '',
    look: {},
    answer: {},
    instructions: '',
    model: null,
    connectors: [{ server: 'crm', level: 'prepare' }],
  });
  expect(mockPost.mock.calls.map(([, body]) => body)).toEqual([{ empty: true }, {}]);
  expect(invalidate).toHaveBeenCalledWith(['startupConfig']);
  expect(invalidate).toHaveBeenCalledWith(['agents']);
  expect(sessionStorage.length).toBe(0);
  expect(await screen.findByText('com_own_agents_saved')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_talk' }));
  expect(where()).toBe(`/c/new?spec=own-${ID}`);
});

it.each([
  ['keeps it on the agent', false, [{ server: 'crm', level: 'write' }]],
  ['takes it off when asked', true, []],
])('says once on the sheet that a service is lost, and a save %s', async (_how, remove, kept) => {
  server.agents = [
    record({
      connectors: [{ server: 'crm', level: 'write' }],
      lost: [{ server: 'crm', label: 'Sales CRM', notice: 'Sales CRM is gone.' }],
    }),
  ];
  /* Lost by a sign-in, the head still lists it among the services. */
  server.connectors = [connector('crm', { levels: [], missing: {} })];
  open(`/agents/own-${ID}`);
  await sheet();
  expect(await screen.findAllByText('com_own_agents_tool_gone')).toHaveLength(1);
  expect(screen.queryByText('Sales CRM is gone.')).toBeNull();
  expect(screen.queryByRole('combobox', { name: /com_own_agents_level_for/ })).toBeNull();
  if (remove) {
    fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_remove_tool Sales CRM' }));
  }
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalled());
  expect(mockPost.mock.calls[0][1]).toEqual({ edit: ID });
  expect(mockPut.mock.calls[0][1]).toMatchObject({
    connectors: kept,
    description: 'Keeps the books.',
  });
});

it('names the services a save left out', async () => {
  server.connectors = [connector('crm')];
  open('/agents/new');
  await sheet();
  await screen.findByText('CRM');
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  await choose(levelOf('CRM'), 'com_own_agents_level_read');
  mockPut.mockResolvedValue({ draft: {}, dropped: ['crm'] });
  fireEvent.click(create());
  expect(await screen.findByText('com_own_agents_dropped CRM')).toBeInTheDocument();
});

it('asks before deleting, saying what stays and what goes', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger typed' } });
  await press('com_ui_delete');
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('com_own_agents_delete_goes_text');
  expect(dialog).toHaveTextContent('com_own_agents_delete_stays_text');
  expect(mockDelete).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'com_ui_delete' }));
  await waitFor(() => expect(where()).toBe('/agents'));
  expect(mockDelete).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`/agents/${ID}$`)));
  expect(sessionStorage.length).toBe(0);
});

it('opens a sheet with the copy the head names, and saves it as a new agent', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  await press('com_ui_duplicate');
  await waitFor(() => expect(nameField()).toHaveValue('Ledger 2'));
  expect(mockPost).toHaveBeenCalledWith(expect.stringMatching(/\/draft$/), { from: ID });
  fireEvent.click(create());
  await waitFor(() => expect(mockPut).toHaveBeenCalled());
  expect(mockPost.mock.calls[1][1]).toEqual({ empty: true });
  expect(mockPut.mock.calls[0][1]).toMatchObject({
    name: 'Ledger 2',
    description: 'Keeps the books.',
    instructions: 'Read the invoices.',
  });
});

it('moves focus to a new sheet on a phone, and back to its row', async () => {
  mockPhone = true;
  open();
  fireEvent.click(await screen.findByRole('link', { name: /com_own_agents_new/ }));
  expect(screen.getByRole('heading', { level: 2, name: 'com_own_agents_new' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
  expect(screen.getByRole('link', { name: /com_own_agents_new/ })).toHaveFocus();
});
