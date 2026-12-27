/**
 * The Agents page: Vera first, then the others by name; each choice of her sheet is saved as it is made and put back when the
 * head refuses it.
 */
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import AgentsView from '../AgentsView';

const mockToast = jest.fn();
const mockPut = jest.fn();
let mockServer: Record<string, any>;

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: {
    get: async () => JSON.parse(JSON.stringify(mockServer)),
    put: (url: string, body: object) => mockPut(url, body),
    delete: async () => ({}),
  },
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Vera'),
  useGetStartupConfig: () => ({
    data: {
      voicePicker: true,
      modelSpecs: {
        list: [
          { name: 'vera', label: 'Assistant', softDefault: true, preset: { agent_id: 'a_vera' } },
          { name: 'ops', label: 'Operations', preset: { agent_id: 'a_ops' } },
          {
            name: 'clienti',
            label: 'Clients',
            description: 'Looks after clients.',
            preset: { agent_id: 'a_clienti' },
          },
        ],
      },
    },
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
  useMediaQuery: () => false,
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/components/Face', () => ({
  Face: ({ look }: { look: { character: string } }) => <i data-character={look.character} />,
  VoiceAvatar: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</>,
  useFaceConfig: () => ({ looks: {} }),
}));
jest.mock('~/components/Face/useOwnGlasses', () => ({ useOwnGlasses: () => false }));
jest.mock('~/components/Logo', () => ({ Logo: () => null, initialsOf: () => 'XX' }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}

function open(path = '/agents') {
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agents" element={<AgentsView />} />
            <Route path="/agents/:voiceId" element={<AgentsView />} />
            <Route path="/c/new" element={null} />
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { invalidate };
}

/** The head: keeps what a write says and answers it. */
function writes(url: string, body: Record<string, any>) {
  if (url.endsWith('/tools')) {
    mockServer.off = body.on
      ? mockServer.off.filter((name: string) => name !== body.server)
      : [...mockServer.off, body.server];
  } else if (url.endsWith('/answer')) {
    Object.assign(mockServer.answer, body);
  } else {
    Object.assign(mockServer.look.own, body);
  }
  return Promise.resolve({ look: mockServer.look.own, answer: mockServer.answer });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPut.mockImplementation(writes);
  mockServer = {
    agentId: 'a_vera',
    look: { own: {}, starting: { character: 'carmen' } },
    answer: {},
    off: [],
    services: [{ name: 'crm', title: 'Sales CRM', mine: true }],
  };
});

const failure = () => mockPut.mockRejectedValue(new Error('refused'));
const crm = () => screen.getByRole('switch', { name: 'Sales CRM' });

it('lists Vera first, then the other agents by name, and opens her sheet', async () => {
  open();
  await screen.findByTestId('vera-sheet');
  const links = within(screen.getByRole('navigation')).getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual([
    'XXcom_vera_name',
    'XXClients',
    'XXOperations',
  ]);
});

it('shows any other agent with a button that starts a chat with it', async () => {
  open('/agents/clienti');
  const sheet = await screen.findByTestId('agent-sheet');
  expect(sheet).toHaveTextContent('Looks after clients.');
  fireEvent.click(within(sheet).getByRole('button', { name: 'com_agents_start_chat' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/c/new?spec=clienti');
});

it('saves a service turned off at once, and puts it back when the head refuses', async () => {
  open();
  await screen.findByTestId('vera-sheet');
  fireEvent.click(crm());
  await waitFor(() => expect(crm()).not.toBeChecked());
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({ message: 'com_settings_saved', status: 'success' }),
  );
  expect(mockPut).toHaveBeenCalledWith(expect.stringMatching(/\/api\/tenant\/vera\/tools$/), {
    server: 'crm',
    on: false,
  });

  failure();
  fireEvent.click(crm());
  await waitFor(() =>
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'com_ui_error_updating_preferences' }),
    ),
  );
  expect(crm()).not.toBeChecked();
});

it('changes the example as they choose, and goes back when the head refuses', async () => {
  open();
  await screen.findByTestId('vera-sheet');
  const example = () => screen.getByTestId('vera-example').textContent;
  expect(example()).toBe('com_vera_example_brief_warm_informal');

  fireEvent.click(screen.getByRole('radio', { name: 'com_vera_answer_direct' }));
  await waitFor(() => expect(example()).toBe('com_vera_example_brief_direct_informal'));
  expect(mockPut).toHaveBeenCalledWith(expect.stringMatching(/\/answer$/), { tone: 'direct' });

  failure();
  fireEvent.click(screen.getByRole('radio', { name: 'com_vera_answer_full' }));
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
  expect(example()).toBe('com_vera_example_brief_direct_informal');
});

it('wears the face they pick and reads the config again, so it shows everywhere', async () => {
  const { invalidate } = open();
  const sheet = await screen.findByTestId('vera-sheet');
  const worn = () => sheet.querySelector('[data-character]')?.getAttribute('data-character');
  expect(worn()).toBe('carmen');

  fireEvent.click(screen.getByRole('radio', { name: 'Nora' }));
  await waitFor(() => expect(worn()).toBe('nora'));
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith(['startupConfig']));
  expect(mockPut).toHaveBeenCalledWith(expect.stringMatching(/\/look$/), { character: 'nora' });
});
