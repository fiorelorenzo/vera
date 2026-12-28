/**
 * Agents of a person's own on the Agents page: the list, the sheet by hand with none, forty and a lost service, what it keeps
 * through a refusal and a reload, the words it says for what the head refuses or does not offer, and nothing at all asked
 * with the switch off.
 */
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import type { ConnectorOption, OwnAgent } from '~/data-provider';
import { OWN_AGENTS_KEY } from '~/data-provider/OwnAgents';
import AgentsRoute from '../AgentsRoute';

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
/* The trial's chat has its own spec (`AgentTrial.test.tsx`); here only where the sheet shows it. */
const mockTrial = jest.fn();
jest.mock('../trial/TrialPanel', () => ({
  __esModule: true,
  default: (props: { fields: { name: string } }) => {
    mockTrial(props);
    return <div data-testid="trial-panel">{props.fields.name}</div>;
  },
}));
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
  look: {},
  answer: {},
  instructions: 'Read the invoices.',
  model: null,
  connectors: [],
  ...extra,
});

let server: {
  agents: OwnAgent[];
  connectors: ConnectorOption[];
  old?: { id: string; name: string; byRole?: boolean; others?: number }[];
};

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
    return JSON.parse(JSON.stringify({ agents: server.agents, old: server.old }));
  });
  mockPost.mockImplementation(async (url: string, body: Record<string, string>) => {
    if (url.endsWith('/draft/save')) {
      const agent = record({ ...draft, updatedAt: '2026-02-02T00:00:00.000Z' });
      server.agents = [agent];
      return { agent, dropped: [] };
    }
    if (body.from) {
      return String(body.from).startsWith('agent_')
        ? {
            draft: record({ name: 'Ledger', connectors: [{ server: 'crm', level: 'read' }] }),
            dropped: [],
            without: ['files'],
            unchecked: [],
            asking: ['crm'],
          }
        : { draft: record({ name: 'Ledger 2' }), dropped: [] };
    }
    draft = {};
    return { draft: { id: 'dr1' }, dropped: [] };
  });
  mockPut.mockImplementation(async (_url: string, body: Record<string, unknown>) => {
    const { draft: _id, ...fields } = body;
    draft = fields;
    return { draft, dropped: [] };
  });
  mockDelete.mockImplementation(async () => {
    server.agents = [];
    return { ok: true };
  });
}

const refused = (code: string) => Promise.reject({ response: { data: { code } } });
/** The head refuses the request to `path` with `code`; every other answers as a draft of the sheet's. */
const refuse = (path: string, code: string) =>
  mockPost.mockImplementation(async (url: string) =>
    url.endsWith(path) ? refused(code) : { draft: { id: 'dr1' }, dropped: [] },
  );
const keptKey = (sheet: string, user = 'u1') => `vera.agentSheet.${user}.${sheet}`;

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

function open(
  path = '/agents',
  client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } }),
) {
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  const view = render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agents/:voiceId?" element={<AgentsRoute />} />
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
  open('/agents/new?sheet=1');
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
  open('/agents/new?sheet=1');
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
  const first = open('/agents/new?sheet=1');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  refuse('/draft/save', 'name_taken');
  fireEvent.click(create());
  await waitFor(() =>
    expect(nameField()).toHaveAccessibleDescription('com_own_agents_err_name_taken 0'),
  );
  expect(nameField()).toHaveFocus();
  expect(nameField()).toHaveValue('Ledger');

  first.unmount();
  open('/agents/new?sheet=1');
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
  open('/agents/new?sheet=1');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  refuse('/draft/save', code);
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
    connector('posta', { levels: ['read', 'write'], missing: { prepare: 'drafts_untold' } }),
    ...Array.from({ length: 36 }, (_, n) => connector(`s${n}`)),
  ];
  open('/agents/new?sheet=1');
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

  fireEvent.click(levelOf('POSTA'));
  expect(await screen.findByText('com_own_agents_why_drafts_untold')).toBeInTheDocument();
});

it('says an agent that is not theirs is not here, with the way to the list, and shows no other sheet', async () => {
  server.agents = [record()];
  open(`/agents/own-${'c'.repeat(24)}`);
  const notHere = await screen.findByTestId('agent-not-here');
  expect(notHere).toHaveTextContent('com_own_agents_not_here');
  expect(screen.queryByTestId('vera-sheet')).toBeNull();
  expect(screen.queryByTestId('own-agent-sheet')).toBeNull();
  fireEvent.click(within(notHere).getByRole('link', { name: 'com_own_agents_see_list' }));
  await screen.findByTestId('vera-sheet');
  expect(where()).toBe('/agents');
});

it('says nothing of an agent the list it holds lacks while the list is being read again', async () => {
  server.agents = [record()];
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  /* A list read before the agent was made, on another device. */
  client.setQueryData(OWN_AGENTS_KEY, { agents: [] });
  open(`/agents/own-${ID}`, client);
  expect(screen.queryByTestId('agent-not-here')).toBeNull();
  await sheet();
  expect(screen.queryByTestId('agent-not-here')).toBeNull();
});

it('saves what was chosen, says it can be talked to now and starts that chat', async () => {
  server.connectors = [connector('crm'), connector('wiki')];
  const { invalidate } = open('/agents/new?sheet=1');
  await sheet();
  await screen.findByText('CRM');
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  await choose(levelOf('CRM'), 'com_own_agents_level_prepare');
  fireEvent.submit(await sheet());

  await waitFor(() => expect(where()).toBe(`/agents/own-${ID}`));
  expect(mockPut.mock.calls[0][1]).toEqual({
    name: 'Ledger',
    look: {},
    answer: {},
    instructions: '',
    model: null,
    connectors: [{ server: 'crm', level: 'prepare' }],
    draft: 'dr1',
  });
  expect(mockPost.mock.calls.map(([, body]) => body)).toEqual([{ empty: true }, { draft: 'dr1' }]);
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
  expect(mockPost.mock.calls[0][1]).toEqual({ edit: ID, version: '2026-01-01T00:00:00.000Z' });
  expect(mockPut.mock.calls[0][1]).toMatchObject({ connectors: kept });
});

it('says a signed-out service is to be connected again, with the way there', async () => {
  server.agents = [
    record({
      connectors: [{ server: 'crm', level: 'write' }],
      lost: [{ server: 'crm', label: 'Sales CRM', notice: 'Sales CRM is gone.', signIn: true }],
    }),
  ];
  open(`/agents/own-${ID}`);
  const form = await sheet();
  expect(
    await within(form).findByRole('link', { name: 'com_own_agents_reconnect_link' }),
  ).toHaveAttribute('href', '/connections');
  expect(screen.queryByText('com_own_agents_tool_gone')).toBeNull();
  expect(screen.getByText('com_own_agents_reconnect_row Sales CRM')).toBeInTheDocument();
  expect(screen.queryByText(/com_own_agents_lost_row/)).toBeNull();
});

const theirs = { instructions: 'Theirs.', updatedAt: '2026-03-03T00:00:00.000Z' };
const field = () => screen.getByRole('textbox', { name: 'com_own_agents_instructions' });
const save = () => screen.getByRole('button', { name: 'com_ui_save' });

it('keeps their words when the agent was changed elsewhere, shows the new one and saves over it', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Mine' } });
  server.agents = [record(theirs)];
  refuse('/draft', 'agent_changed');
  fireEvent.click(save());

  expect(await screen.findByText('com_own_agents_changed')).toBeInTheDocument();
  expect(screen.queryByText(/com_own_agents_err/)).toBeNull();
  expect(nameField()).toHaveValue('Mine');
  expect(save()).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_show_new' }));
  expect(field()).toHaveValue('Theirs.');
  expect(nameField()).toHaveValue('Ledger');
  expect(nameField()).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_show_mine' }));
  expect(nameField()).toHaveValue('Mine');

  head();
  mockPost.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_save_over' }));
  await waitFor(() => expect(screen.queryByText('com_own_agents_changed')).toBeNull());
  expect(mockPost.mock.calls[0][1]).toEqual({ edit: ID, version: theirs.updatedAt });
  expect(mockPut.mock.calls[mockPut.mock.calls.length - 1][1]).toMatchObject({ name: 'Mine' });
});

it('knows after a reload that words were typed over an older version, for this person alone', async () => {
  const base = { name: 'Ledger', look: {}, answer: {}, instructions: 'Read the invoices.' };
  const words = (name: string) =>
    JSON.stringify({
      version: '2026-01-01T00:00:00.000Z',
      base: { ...base, model: null, connectors: [] },
      values: { ...base, name, model: null, connectors: [] },
    });
  sessionStorage.setItem(keptKey(ID), words('Mine'));
  sessionStorage.setItem(keptKey(ID, 'u2'), words('Somebody else’s'));
  server.agents = [record(theirs)];
  open(`/agents/own-${ID}`);
  await sheet();
  expect(nameField()).toHaveValue('Mine');
  expect(screen.getByText('com_own_agents_changed')).toBeInTheDocument();
});

it('unlocks before the list is read again, so the refused field takes the focus', async () => {
  open('/agents/new?sheet=1');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  refuse('/draft/save', 'name_taken');
  mockGet.mockImplementation(() => new Promise(() => undefined));
  /* jsdom focuses a field a disabled fieldset holds, a browser does not: asked at the moment of the focus. */
  const locked: boolean[] = [];
  const focus = jest.spyOn(nameField(), 'focus').mockImplementation(function (this: HTMLElement) {
    locked.push(this.closest('fieldset[disabled]') != null);
  });
  fireEvent.click(create());
  await waitFor(() => expect(focus).toHaveBeenCalled());
  expect(locked).toEqual([false]);
  expect(nameField()).toBeEnabled();
});

it('says the save failed when the head calls it changed and nothing newer arrives', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Mine' } });
  refuse('/draft', 'agent_changed');
  fireEvent.click(save());
  expect(await screen.findByText('com_own_agents_err_save 0')).toBeInTheDocument();
  expect(screen.queryByText('com_own_agents_changed')).toBeNull();
  expect(nameField()).toHaveValue('Mine');
});

it('locks the sheet while it saves and says so', async () => {
  open('/agents/new?sheet=1');
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  mockPut.mockImplementation(() => new Promise(() => undefined));
  fireEvent.click(create());
  expect(await screen.findByRole('button', { name: 'com_own_agents_saving' })).toBeDisabled();
  expect(nameField()).toBeDisabled();
});

it('offers the words for an agent deleted elsewhere as a new one', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  fireEvent.change(nameField(), { target: { value: 'Mine' } });
  server.agents = [];
  refuse('/draft', 'not_found');
  fireEvent.click(save());

  await waitFor(() => expect(where()).toBe('/agents/new?sheet=1'));
  expect(await screen.findByText('com_own_agents_deleted_elsewhere')).toBeInTheDocument();
  expect(nameField()).toHaveValue('Mine');
  head();
  mockPost.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_save_as_new' }));
  await waitFor(() => expect(where()).toBe(`/agents/own-${ID}`));
  expect(mockPost.mock.calls[0][1]).toEqual({ empty: true });
});

it('takes a delete of an agent already deleted elsewhere as done', async () => {
  server.agents = [record()];
  open(`/agents/own-${ID}`);
  await sheet();
  mockDelete.mockImplementation(async () => {
    server.agents = [];
    return refused('not_found');
  });
  await press('com_ui_delete');
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: 'com_ui_delete' }),
  );
  await waitFor(() => expect(where()).toBe('/agents'));
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_own_agents_deleted' }),
  );
});

it('names the services a save left out', async () => {
  server.connectors = [connector('crm')];
  open('/agents/new?sheet=1');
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
    instructions: 'Read the invoices.',
  });
});

it('moves focus to a new sheet on a phone, and back to its row', async () => {
  mockPhone = true;
  open();
  fireEvent.click(await screen.findByRole('link', { name: /com_own_agents_new/ }));
  /* A new agent starts at Vera's question, which takes the focus. */
  expect(
    screen.getByRole('heading', { level: 3, name: 'com_own_agents_start_question' }),
  ).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
  expect(screen.getByRole('link', { name: /com_own_agents_new/ })).toHaveFocus();
});

it('puts the trial beside the sheet where there is room, with what the sheet says now', async () => {
  open('/agents/new?sheet=1');
  await sheet();
  expect(screen.queryByRole('tab')).toBeNull();
  await screen.findByTestId('trial-panel');
  fireEvent.change(nameField(), { target: { value: 'Ledger' } });
  expect(screen.getByTestId('trial-panel')).toHaveTextContent('Ledger');
});

it('shows the sheet and the trial as two tabs on a narrow page, and reads the chat only when asked for', async () => {
  mockPhone = true;
  open('/agents/new?sheet=1');
  await sheet();
  const tab = (name: string) => screen.getByRole('tab', { name });
  expect(tab('com_own_agents_trial_sheet')).toHaveAttribute('aria-selected', 'true');
  expect(mockTrial).not.toHaveBeenCalled();

  fireEvent.click(tab('com_own_agents_trial'));
  const panel = await screen.findByTestId('trial-panel');
  expect(tab('com_own_agents_trial')).toHaveAttribute('aria-selected', 'true');

  /* Back on the sheet the trial stays, so that an answer on its way is not stopped. */
  fireEvent.click(tab('com_own_agents_trial_sheet'));
  expect(screen.getByTestId('trial-panel')).toBe(panel);
});

it('keeps the sheet from being saved while a trial message is on its way', async () => {
  open('/agents/new?sheet=1');
  await sheet();
  await screen.findByTestId('trial-panel');
  act(() => mockTrial.mock.lastCall[0].onBusy(true));
  expect(create()).toBeDisabled();
  act(() => mockTrial.mock.lastCall[0].onBusy(false));
  expect(create()).toBeEnabled();
});

it('lists an agent of the old builder, fills a new sheet from it, and offers to delete it once saved', async () => {
  server.connectors = [connector('crm')];
  server.old = [{ id: 'agent_ledger', name: 'Ledger' }];
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'com_own_agents_old_bring' }));
  expect(where()).toBe('/agents/new?from=agent_ledger');
  expect(await screen.findByText(/com_own_agents_old_without/)).toBeInTheDocument();
  expect(await screen.findByText('com_own_agents_old_asks')).toBeInTheDocument();
  expect(mockPost).toHaveBeenCalledWith(expect.stringMatching(/\/draft$/), {
    from: 'agent_ledger',
  });
  expect(mockDelete).not.toHaveBeenCalled();
  fireEvent.click(create());
  expect(await screen.findByText(/com_own_agents_old_offer/)).toBeInTheDocument();
});

it('says who else loses an old agent, and offers no delete of one a role uses', async () => {
  server.old = [
    { id: 'agent_ledger', name: 'Ledger', others: 2 },
    { id: 'agent_team', name: 'Team', byRole: true },
  ];
  open();
  await screen.findByText('com_own_agents_old_shared_role');
  expect(screen.queryByRole('button', { name: 'com_own_agents_old_menu Team' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_old_menu Ledger' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_delete' }));
  expect(await screen.findByText('com_own_agents_old_delete_others 2')).toBeInTheDocument();
});
