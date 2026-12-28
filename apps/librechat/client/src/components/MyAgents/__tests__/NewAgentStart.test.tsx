/**
 * The first page of a new agent: what it offers, the words it keeps through a reload and a failure, the preparing that
 * stops when the page is left, and the sheet it opens, filled and unsaved, with the words that asked for each service.
 */
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import type { OwnAgent } from '~/data-provider';
import AgentsView from '../AgentsView';

const mockPost = jest.fn();
let mockAgents: OwnAgent[] = [];
let mockUser: { id?: string } = { id: 'u1' };

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: {
    get: async (url: string) => {
      if (url.endsWith('/tenant/vera')) {
        return { agentId: 'a_vera', look: null, answer: {}, off: [], services: [] };
      }
      if (url.endsWith('/options')) {
        const connector = {
          logo: '',
          mine: true,
          levels: ['read', 'prepare', 'write'],
          missing: {},
        };
        return {
          connectors: [
            { server: 'crm', label: 'CRM', ...connector },
            { server: 'mail', label: 'Mail', ...connector },
          ],
          limits: {
            agents: 20,
            connectors: 30,
            name: 40,
            description: 160,
            instructions: 8000,
          },
        };
      }
      return { agents: mockAgents };
    },
    post: (url: string, body: object, options: { signal?: AbortSignal }) =>
      mockPost(url, body, options),
  },
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Vera'),
  ...jest.requireActual('~/data-provider/OwnAgents'),
  useGetStartupConfig: () => ({
    data: {
      ownAgents: true,
      modelSpecs: {
        list: [{ name: 'vera', label: 'Vera', softDefault: true, preset: { agent_id: 'a_vera' } }],
      },
    },
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
  useMediaQuery: () => false,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    [key, ...Object.values(values ?? {})].join(' '),
  useAuthContext: () => ({ user: mockUser }),
}));
jest.mock('~/components/Face', () => ({
  Face: () => null,
  VoiceAvatar: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</>,
  useFaceConfig: () => undefined,
}));
jest.mock('~/components/Logo', () => ({ Logo: () => null, initialsOf: () => 'XX' }));
jest.mock('~/components/Teams/TeamsNearby', () => ({ __esModule: true, default: () => null }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));
/* The trial's chat has its own spec; the sheet here is the new one, with it beside. */
jest.mock('../trial/TrialPanel', () => ({ __esModule: true, default: () => null }));

const SENTENCE = 'Look up customers in the CRM and draft the mail.';
const LEAVE = 'leave';
const BACK = 'back';
const prepared = {
  sheet: {
    name: 'Customers',
    look: {},
    answer: {},
    instructions: 'You follow the customers.',
    model: null,
    connectors: [
      { server: 'crm', level: 'read' },
      { server: 'mail', level: 'prepare' },
    ],
  },
  asked: {
    crm: { level: 'read', words: 'customers in the CRM' },
    mail: { level: 'prepare', words: 'draft the mail' },
  },
};

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{location.pathname + location.search}</output>
      <button type="button" onClick={() => navigate('/agents/vera')}>
        {LEAVE}
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        {BACK}
      </button>
    </>
  );
}

/** The page at the last of `paths`, as come to through the others. */
function open(...paths: string[]) {
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  return render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={paths.length > 0 ? paths : ['/agents/new']}>
          <Routes>
            <Route path="/agents/:voiceId?" element={<AgentsView />} />
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}

const start = () => screen.findByTestId('new-agent-start');
const box = () => screen.getByRole('textbox', { name: 'com_own_agents_start_question' });
const send = () => screen.getByRole('button', { name: 'com_own_agents_start_send' });
const where = () => screen.getByTestId('where').textContent;
const say = async () => {
  await start();
  fireEvent.change(box(), { target: { value: SENTENCE } });
  fireEvent.click(send());
  await waitFor(() => expect(mockPost).toHaveBeenCalled());
};

beforeEach(() => {
  mockPost.mockReset();
  mockAgents = [];
  mockUser = { id: 'u1' };
  sessionStorage.clear();
});

it('asks its question with an empty box, and offers a copy only with an agent to copy', async () => {
  const first = open();
  await start();
  expect(box()).toHaveValue('');
  expect(send()).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'com_own_agents_start_from' })).toBeNull();
  first.unmount();

  mockAgents = [
    {
      id: 'b'.repeat(24),
      updatedAt: '2026-01-01T00:00:00.000Z',
      name: 'Ledger',
      look: {},
      answer: {},
      instructions: '',
      model: null,
      connectors: [],
    },
  ];
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'com_own_agents_start_from' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Ledger' }));
  expect(where()).toBe(`/agents/new?from=${'b'.repeat(24)}`);
});

it('shows the words kept for the person whose id arrives after the page', async () => {
  sessionStorage.setItem('vera.agentSheet.u1.sentence', SENTENCE);
  /* As after a reload: signed in, the id still to come. */
  mockUser = {};
  open();
  await start();
  expect(box()).toHaveValue('');
  mockUser = { id: 'u1' };
  /* Any state of the page changing renders it again, as the arrival of the person does. */
  fireEvent.click(screen.getByRole('link', { name: /com_own_agents_new/ }));
  await waitFor(() => expect(box()).toHaveValue(SENTENCE));
});

it('opens the sheet by hand without asking anything of a model', async () => {
  open();
  await start();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_start_manual' }));
  expect(await screen.findByTestId('own-agent-sheet')).toBeVisible();
  expect(where()).toBe('/agents/new?sheet=1');
  expect(mockPost).not.toHaveBeenCalled();
});

it('goes back past the question from a sheet filled by hand, not to the sheet again', async () => {
  open('/agents/vera', '/agents/new');
  await start();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_start_manual' }));
  await screen.findByTestId('own-agent-sheet');
  fireEvent.change(screen.getByRole('textbox', { name: 'com_own_agents_name' }), {
    target: { value: 'Mine' },
  });
  fireEvent.click(screen.getByRole('button', { name: BACK }));
  expect(where()).toBe('/agents/vera');
});

it('shows that Vera is preparing, then the sheet filled, with the words beside what she turned on', async () => {
  const head = Promise.withResolvers<typeof prepared>();
  mockPost.mockReturnValue(head.promise);
  const first = open();
  await say();

  expect(mockPost.mock.calls[0][1]).toEqual({ sentence: SENTENCE });
  /* Said to a screen reader as it changes. */
  expect(screen.getByText('com_own_agents_start_preparing')).toHaveAttribute('role', 'status');
  expect(box()).toHaveAttribute('readonly');
  expect(send()).toBeDisabled();

  await act(async () => head.resolve(prepared));

  const sheet = await screen.findByTestId('own-agent-sheet');
  expect(where()).toBe('/agents/new?sheet=1');
  expect(within(sheet).getByText('com_own_agents_prepared')).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'com_own_agents_name' })).toHaveValue('Customers');
  expect(await screen.findByText('com_own_agents_said customers in the CRM')).toBeInTheDocument();
  expect(screen.getByText('com_own_agents_said draft the mail')).toBeInTheDocument();
  /* One request, which wrote nothing: the sheet is this tab's until it is saved. */
  expect(mockPost).toHaveBeenCalledTimes(1);

  /* Their own words go from a service once they change it, and stay so after a reload. */
  fireEvent.click(screen.getByRole('combobox', { name: 'com_own_agents_level_for CRM' }));
  fireEvent.click(await screen.findByRole('option', { name: /com_own_agents_level_off/ }));
  await waitFor(() =>
    expect(screen.queryByText('com_own_agents_said customers in the CRM')).toBeNull(),
  );
  first.unmount();
  open('/agents/new');
  await screen.findByTestId('own-agent-sheet');
  expect(where()).toBe('/agents/new?sheet=1');
  expect(await screen.findByText('com_own_agents_said draft the mail')).toBeInTheDocument();
  expect(screen.queryByText('com_own_agents_said customers in the CRM')).toBeNull();
});

it('says what acting by itself would take, beside a service left below it or off, until it is changed', async () => {
  mockPost.mockResolvedValue({
    sheet: { ...prepared.sheet, connectors: [{ server: 'crm', level: 'read' }] },
    asked: {
      crm: { level: 'read', words: 'customers in the CRM', needsWrite: true },
      mail: { level: null, words: 'draft the mail', needsWrite: true },
    },
  });
  open();
  await say();

  await screen.findByText('com_own_agents_said draft the mail');
  expect(screen.getAllByText('com_own_agents_needs_write')).toHaveLength(2);
  /* Off stays off until the person turns it on. */
  const level = (name: string) =>
    screen.getByRole('combobox', { name: `com_own_agents_level_for ${name}` });
  expect(level('Mail')).toHaveTextContent('com_own_agents_level_off');
  expect(level('Mail')).toHaveAccessibleDescription(/com_own_agents_needs_write/);

  fireEvent.click(level('CRM'));
  fireEvent.click(await screen.findByRole('option', { name: /com_own_agents_level_write/ }));
  await waitFor(() => expect(screen.getAllByText('com_own_agents_needs_write')).toHaveLength(1));
  expect(screen.queryByText('com_own_agents_said customers in the CRM')).toBeNull();
  expect(screen.getByText('com_own_agents_said draft the mail')).toBeInTheDocument();
});

it('opens the sheet with the sentence as instructions and one line where Vera could not', async () => {
  mockPost.mockResolvedValue({
    sheet: { ...prepared.sheet, name: '', instructions: SENTENCE, connectors: [] },
    asked: {},
    failed: true,
  });
  open();
  await say();

  const sheet = await screen.findByTestId('own-agent-sheet');
  expect(within(sheet).getByText('com_own_agents_prepare_failed')).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'com_own_agents_instructions' })).toHaveValue(
    SENTENCE,
  );
  expect(mockPost).toHaveBeenCalledTimes(1);
});

it.each([
  ['draft_limit', 'com_own_agents_start_limit'],
  ['draft_busy', 'com_own_agents_start_busy'],
  ['agent_limit', 'com_own_agents_err_agent_limit 20'],
  [undefined, 'com_own_agents_start_failed'],
])('keeps the words and says why where the head refuses with %s', async (code, line) => {
  mockPost.mockRejectedValue({ response: { data: { code } } });
  const first = open();
  await say();

  expect(await screen.findByRole('alert')).toHaveTextContent(line);
  expect(box()).toHaveValue(SENTENCE);
  first.unmount();
  open();
  await start();
  expect(box()).toHaveValue(SENTENCE);
  expect(mockPost).toHaveBeenCalledTimes(1);
});

it('stops preparing when the page is left, and opens no sheet', async () => {
  const head = Promise.withResolvers<typeof prepared>();
  mockPost.mockReturnValue(head.promise);
  open();
  await say();
  const { signal } = mockPost.mock.calls[0][2];

  fireEvent.click(screen.getByRole('button', { name: LEAVE }));
  expect(signal.aborted).toBe(true);
  await act(async () => head.resolve(prepared));
  expect(where()).toBe('/agents/vera');
  expect(sessionStorage.getItem('vera.agentSheet.u1.new')).toBeNull();
  expect(sessionStorage.getItem('vera.agentSheet.u1.sentence')).toBe(SENTENCE);
});
