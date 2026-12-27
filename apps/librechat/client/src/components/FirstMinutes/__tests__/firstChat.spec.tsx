/**
 * The chat that opens after the screens wears the face chosen on them and answers as chosen, with no reload, also when the
 * person presses on while the choices are still being saved. The data hooks are the real ones; only the requests are answered here.
 */
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { VeraChange } from '~/data-provider';
import { useFaceConfig } from '~/components/Face';
import { useFirstChatGreeting } from '../account';
import FirstMinutes from '../FirstMinutes';
import store from '~/store';

/** What the head holds, and the writes it has been sent and not yet taken. */
const mockHead = {
  look: {} as Record<string, string>,
  answer: {} as Record<string, string>,
  held: [] as Array<() => void>,
  chats: [] as Array<{ conversationId: string }>,
};

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const get = async (url: string) => {
    if (url.endsWith('/first-minutes')) return { step: 'look', ready: true, admin: false };
    if (url.endsWith('/tenant/vera')) {
      return {
        agentId: 'agent_v',
        look: { own: mockHead.look, starting: { character: 'bob' } },
        answer: mockHead.answer,
        off: [],
        services: [],
      };
    }
    throw new Error(`unexpected GET ${url}`);
  };
  const put = (url: string, body: Record<string, string>) =>
    new Promise((resolve) => {
      if (url.endsWith('/first-minutes')) return resolve(undefined);
      mockHead.held.push(() => {
        Object.assign(url.endsWith('/look') ? mockHead.look : mockHead.answer, body);
        resolve({ look: mockHead.look, answer: mockHead.answer, off: [] });
      });
    });
  return {
    ...actual,
    request: { ...actual.request, get, put, delete: async () => undefined },
    dataService: {
      ...actual.dataService,
      /* As the head answers it: the person's own look merged over the installation's. */
      getStartupConfig: async () => ({
        face: { style: 'flat', looks: { vera: { character: 'bob', ...mockHead.look } } },
      }),
      listConversations: async () => ({ conversations: mockHead.chats, nextCursor: null }),
    },
  };
});
jest.mock(
  '~/hooks/useLocalize',
  () => () => (key: string, values?: { name?: string }) =>
    values?.name ? `${key}:${values.name}` : key,
);
jest.mock('~/routes/useAuthRedirect', () => () => ({
  user: { name: 'Elisa Fontana' },
  isAuthenticated: true,
}));
jest.mock('../useHelp', () => () => ({ rows: [], loading: false }));
jest.mock('../NotifyStep', () => () => null);
jest.mock('~/components/Face/Face', () => ({ Face: () => null }));
jest.mock(
  '~/components/MyAgents/VeraLookSection',
  () =>
    ({ onChange }: { onChange: (change: VeraChange) => void }) => (
      <button
        type="button"
        data-testid="choose-face"
        onClick={() => onChange({ part: 'look', key: 'character', value: 'nora' })}
      />
    ),
);
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

/** What the chat had the first time it was drawn. */
let opened: { face?: string; tone?: string } | undefined;

function Chat() {
  const face = useFaceConfig();
  const greeting = useFirstChatGreeting();
  opened ??= { face: face?.looks?.vera?.character, tone: mockHead.answer.tone };
  return <div data-testid="chat">{greeting}</div>;
}

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

/** Walks the screens choosing a face and a tone, and presses Start, with the head still to take the first write. */
async function chooseAndStart() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.lang, 'it');
          set(store.user, { id: 'u1', name: 'Elisa Fontana' } as never);
        }}
      >
        <MemoryRouter initialEntries={['/welcome/look']}>
          <Routes>
            <Route path="/welcome/:step?" element={<FirstMinutes />} />
            <Route path="/c/new" element={<Chat />} />
          </Routes>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByTestId('choose-face'));
  await press('com_ui_skip');
  await act(async () => {
    fireEvent.click(screen.getByRole('radio', { name: 'com_vera_answer_direct' }));
  });
  await press('com_ui_skip');
  await press('com_welcome_start');
}

beforeEach(() => {
  opened = undefined;
  mockHead.look = {};
  mockHead.answer = {};
  mockHead.held = [];
  mockHead.chats = [];
  sessionStorage.clear();
});

it('opens the chat once the face and the answers chosen are on the head', async () => {
  await chooseAndStart();
  expect(screen.queryByTestId('chat')).toBeNull();
  /* Nothing leads elsewhere while the chat is about to open. */
  expect(screen.getByRole('button', { name: 'com_ui_back' })).toBeDisabled();
  /* The writes go one at a time, in the order they were made. */
  await act(async () => mockHead.held.shift()?.());
  expect(screen.queryByTestId('chat')).toBeNull();
  await act(async () => mockHead.held.shift()?.());
  expect(await screen.findByTestId('chat')).toHaveTextContent(
    /^com_ui_greeting_good_(morning|afternoon|evening)_named:Elisa$/,
  );
  expect(opened).toEqual({ face: 'nora', tone: 'direct' });
});

it('forgets the first greeting once the person has a chat, so a later reload does not bring it back', async () => {
  const landing = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecoilRoot
          initializeState={({ set }) =>
            set(store.user, { id: 'u1', name: 'Elisa Fontana' } as never)
          }
        >
          <Chat />
        </RecoilRoot>
      </QueryClientProvider>,
    );
  sessionStorage.setItem('first-minutes:arrived', 'u1');
  const first = landing();
  expect(screen.getByTestId('chat')).toHaveTextContent(/greeting_good_.*_named:Elisa$/);
  first.unmount();

  mockHead.chats = [{ conversationId: 'c1' }];
  const later = landing();
  await waitFor(() => expect(screen.getByTestId('chat')).toBeEmptyDOMElement());
  later.unmount();

  landing();
  expect(screen.getByTestId('chat')).toBeEmptyDOMElement();
});

/* Last: the write it leaves unanswered holds the queue. */
it('lets the person in when a write is never answered', async () => {
  jest.useFakeTimers();
  await chooseAndStart();
  expect(screen.queryByTestId('chat')).toBeNull();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(4000);
  });
  expect(screen.getByTestId('chat')).toBeInTheDocument();
  jest.useRealTimers();
});
