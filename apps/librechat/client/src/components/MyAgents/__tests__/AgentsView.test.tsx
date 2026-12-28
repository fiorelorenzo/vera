/**
 * The Agents page: the first agent first, then the others by name; each choice of her sheet is saved as it is made (where the
 * arrow keys walk, when they stop) and put back when the head refuses it; on a phone focus follows.
 */
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import { forgetVeraChoices, setVeraOwner } from '~/data-provider/Vera';
import AgentsView from '../AgentsView';

const mockToast = jest.fn();
const mockPut = jest.fn();
let mockServer: Record<string, any>;
let mockPhone = false;
let mockPickerOff = false;
const mockOwn = `own-${'a'.repeat(24)}`;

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
  ...jest.requireActual('~/data-provider/OwnAgents'),
  useGetStartupConfig: () => ({
    data: {
      voicePicker: !mockPickerOff,
      modelSpecs: {
        list: [
          ...(mockPickerOff
            ? [{ name: mockOwn, label: 'Ledger', preset: { agent_id: 'agent_own_1' } }]
            : []),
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
  useMediaQuery: () => mockPhone,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { id: 'u1' } }),
}));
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
  const { unmount } = render(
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
  return { invalidate, unmount };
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
  mockPickerOff = false;
  jest.clearAllMocks();
  forgetVeraChoices();
  mockPhone = false;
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

const radio = (name: string) => screen.getByRole('radio', { name });
/** An arrow key on `from` that chooses `to`, as a radio group does it. */
const arrow = async (from: string, to: string) => {
  fireEvent.keyDown(radio(from), { key: 'ArrowRight' });
  fireEvent.click(radio(to));
  await waitFor(() => expect(radio(to)).toBeChecked());
};

it('lists the first agent first, under its label, and opens her sheet', async () => {
  open();
  const sheet = await screen.findByTestId('vera-sheet');
  const links = within(screen.getByRole('navigation')).getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual([
    'XXAssistant',
    'XXClients',
    'XXOperations',
  ]);
  fireEvent.click(within(sheet).getByRole('button', { name: 'com_agents_start_chat' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/c/new?spec=vera');
});

it('with the voice picker off, lists the person’s own agents beside the one a new chat starts on', async () => {
  mockPickerOff = true;
  open();
  const list = await screen.findByRole('navigation', { name: 'com_vera_list_label' });
  /* No installation voice is the default here, so only the own one can be started. */
  expect(
    within(list)
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual([expect.stringContaining('Ledger')]);
});

it('saves what the arrow keys walk over once, where they stop', async () => {
  open();
  await screen.findByTestId('vera-sheet');
  await arrow('com_vera_answer_warm', 'com_vera_answer_direct');
  await arrow('com_vera_answer_direct', 'com_vera_answer_warm');
  await arrow('com_vera_answer_warm', 'com_vera_answer_direct');
  expect(mockPut).not.toHaveBeenCalled();
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockPut.mock.calls).toEqual([[expect.stringMatching(/\/answer$/), { tone: 'direct' }]]);
});

it('sends a walked choice at once as they leave the group or the page', async () => {
  const { unmount } = open();
  await screen.findByTestId('vera-sheet');
  await arrow('com_vera_answer_warm', 'com_vera_answer_direct');
  fireEvent.blur(radio('com_vera_answer_direct'), { relatedTarget: document.body });
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1), { timeout: 200 });

  await arrow('com_vera_answer_brief', 'com_vera_answer_full');
  unmount();
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2), { timeout: 200 });
  expect(mockPut.mock.calls[1][1]).toEqual({ length: 'full' });
});

/** The head answers no write until `release`. */
function held() {
  const answers: Array<() => void> = [];
  mockPut.mockImplementation(
    (url: string, body: Record<string, any>) =>
      new Promise((resolve) => answers.push(() => resolve(writes(url, body)))),
  );
  return async () => {
    while (answers.length > 0) {
      answers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
}

const bodies = () => mockPut.mock.calls.map(([, body]) => body);

/** A closed or hidden page: what `fetch` was asked to send, while `act` runs. */
async function leaving(act: () => Promise<void>) {
  const sent = jest.fn(async (_url: string, _options: RequestInit) => ({ ok: true }));
  const { fetch } = global;
  global.fetch = sent as unknown as typeof global.fetch;
  try {
    await act();
    return sent.mock.calls.map(([, options]) => JSON.parse(options.body as string));
  } finally {
    global.fetch = fetch;
  }
}

const choose = async (name: string) => {
  fireEvent.click(radio(name));
  await waitFor(() => expect(radio(name)).toBeChecked());
};

it('sends what still waits behind a slower write as the page closes, and not again', async () => {
  const release = held();
  open();
  await screen.findByTestId('vera-sheet');
  await choose('com_vera_answer_direct');
  await choose('com_vera_answer_full');
  expect(bodies()).toEqual([{ tone: 'direct' }]);
  const away = await leaving(async () => {
    fireEvent(window, new Event('pagehide'));
  });
  expect(away).toEqual([{ length: 'full' }]);
  await release();
  expect(bodies()).toEqual([{ tone: 'direct' }]);
});

it('never sends an older value after the one a hidden tab sent', async () => {
  const release = held();
  open();
  await screen.findByTestId('vera-sheet');
  await choose('com_vera_answer_direct');
  await choose('com_vera_answer_full');
  await arrow('com_vera_answer_full', 'com_vera_answer_brief');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  const away = await leaving(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  Reflect.deleteProperty(document, 'visibilityState');
  expect(away).toEqual([{ length: 'brief' }]);
  await release();
  expect(bodies()).toEqual([{ tone: 'direct' }]);
});

it('keeps the order of writes when the page is left and opened again', async () => {
  const release = held();
  const { unmount } = open();
  await screen.findByTestId('vera-sheet');
  await choose('com_vera_answer_direct');
  unmount();
  open();
  await screen.findByTestId('vera-sheet');
  await choose('com_vera_answer_warm');
  expect(bodies()).toEqual([{ tone: 'direct' }]);
  await release();
  expect(bodies()).toEqual([{ tone: 'direct' }, { tone: 'warm' }]);
});

it.each([
  ['signs out', () => forgetVeraChoices()],
  ['is replaced by another account', () => setVeraOwner('second')],
])('drops what was not sent when the person %s', async (_how, end) => {
  setVeraOwner('first');
  const release = held();
  open();
  await screen.findByTestId('vera-sheet');
  await choose('com_vera_answer_direct');
  await choose('com_vera_answer_full');
  end();
  const away = await leaving(async () => {
    fireEvent(window, new Event('pagehide'));
    await release();
  });
  expect(away).toEqual([]);
  expect(bodies()).toEqual([{ tone: 'direct' }]);
  expect(mockToast).not.toHaveBeenCalled();
});

it('sends a walked choice by a request that outlives the page as it is closed', async () => {
  const sent = jest.fn(async () => ({ ok: true }));
  const { fetch } = global;
  global.fetch = sent as unknown as typeof global.fetch;
  open();
  await screen.findByTestId('vera-sheet');
  await arrow('com_vera_answer_warm', 'com_vera_answer_direct');
  fireEvent(window, new Event('pagehide'));
  expect(sent).toHaveBeenCalledWith(
    expect.stringMatching(/\/api\/tenant\/vera\/answer$/),
    expect.objectContaining({ method: 'PUT', keepalive: true, body: '{"tone":"direct"}' }),
  );
  expect(mockPut).not.toHaveBeenCalled();
  global.fetch = fetch;
});

it('moves focus to the agent opened on a phone, and back to its row', async () => {
  mockPhone = true;
  open();
  fireEvent.click(await screen.findByRole('link', { name: /Clients/ }));
  expect(screen.getByRole('heading', { level: 2, name: 'Clients' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
  expect(screen.getByRole('link', { name: /Clients/ })).toHaveFocus();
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
