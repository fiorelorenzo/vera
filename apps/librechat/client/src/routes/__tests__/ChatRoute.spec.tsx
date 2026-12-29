import React from 'react';
import { getDefaultStore } from 'jotai';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { submissionByIndex } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TConversation, TSubmission } from 'librechat-data-provider';
import { mainTextareaId } from '~/common';
import ChatRoute from '../ChatRoute';

const mockSetConversation = jest.fn();
const mockFetchConversation = jest.fn();
const mockPrefetchMessages = jest.fn();
const mockHasSetConversation = { current: true };
let mockConversation: Partial<TConversation> | null = { conversationId: 'chat-a' };
const mockConfig = {};
const mockRefetchStartup = jest.fn();
const mockShowToast = jest.fn();
const mockRefetchEndpoints = jest.fn();
let mockDefaultSpec: { name: string; preset: object } | undefined;
let mockQuerySettings: (params: Record<string, string>) => object = () => ({});
let mockStartupQuery: {
  data: object | undefined;
  dataUpdatedAt?: number;
  isError: boolean;
  refetch: jest.Mock;
} = {
  data: mockConfig,
  dataUpdatedAt: 1000,
  isError: false,
  refetch: mockRefetchStartup,
};
let mockEndpointsQuery = {
  data: mockConfig as object | undefined,
  isLoading: false,
  isError: false,
  refetch: mockRefetchEndpoints,
};
const mockRoles = { USER: {} };
let mockAssistantListMap = {};
let mockAgentsMap: Record<string, object> = {};
type NewConversation = { template?: Partial<TConversation>; preset?: Partial<TConversation> };
const mockNewConversation = jest.fn(({ template }: NewConversation) => {
  mockConversation = { conversationId: 'new', ...template };
  mockSetConversation();
});

jest.mock('recoil', () => ({
  useRecoilValue: () => false,
  useRecoilCallback: () => () => {},
}));
jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    useCreateConversationAtom: () => ({
      conversation: mockConversation,
      hasSetConversation: mockHasSetConversation,
    }),
  },
}));
jest.mock('~/store/temporary', () => ({ __esModule: true, default: {} }));
jest.mock('../useAuthRedirect', () => ({
  __esModule: true,
  default: () => ({ isAuthenticated: true, roles: mockRoles }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetModelsQuery: () => ({ data: mockConfig }),
}));
jest.mock('~/data-provider', () => ({
  usePrefetchConversationMessages: (id: string, enabled: boolean) =>
    mockPrefetchMessages(id, enabled),
  useGetStartupConfig: () => mockStartupQuery,
  useGetEndpointsQuery: () => mockEndpointsQuery,
  useGetAgentByIdQuery: () => ({ isFetched: true }),
  useGetPresetsQuery: () => ({ data: [], isFetched: true }),
  useListAgentsQuery: () => ({}),
  useProjectQuery: () => ({}),
  useGetConvoIdQuery: (id: string, options: { enabled: boolean }) => {
    const { useQuery: query } = jest.requireActual('@tanstack/react-query');
    return query(['conversation', id], () => mockFetchConversation(id), {
      ...options,
      retry: false,
      staleTime: Infinity,
    });
  },
}));
jest.mock('~/hooks', () => ({
  useAssistantListMap: () => mockAssistantListMap,
  useIdChangeEffect: () => {},
  useAppStartup: () => {},
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/Providers', () => ({
  ToolCallsMapProvider: ({ children }: { children: React.ReactNode }) => children,
  useAgentsMapContext: () => mockAgentsMap,
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <span />,
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  defaultSpecAwaitsAgents: () => false,
  processValidSettings: (params: Record<string, string>) => mockQuerySettings(params),
  mergeQuerySettingsWithSpec: (preset: object, query: object) => ({ ...preset, ...query }),
  getDefaultModelSpec: () => ({ default: mockDefaultSpec }),
  getModelSpecPreset: (spec: { name: string; preset: object }) => ({
    ...spec.preset,
    spec: spec.name,
  }),
  getLocalStorageItems: () => ({ lastConversationSetup: {} }),
  hasModelSelection: () => false,
  isNotFoundError: () => false,
  isTemporaryConversation: () => false,
  clearMessagesCache: jest.fn(),
  logger: { log: jest.fn() },
}));
jest.mock('~/components/Chat/ChatView', () => ({
  __esModule: true,
  default: ({ historyReady }: { historyReady: boolean }) => (
    <div data-testid="composer" data-history-ready={historyReady}>
      {mockConversation?.conversationId}
      <input aria-label="Draft" />
    </div>
  ),
}));

function Harness() {
  const [, update] = React.useReducer((n: number) => n + 1, 0);
  mockSetConversation.mockImplementation(update);
  return <ChatRoute />;
}

function setup(initialEntries = ['/c/chat-a'], initialIndex = initialEntries.length - 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: '/c/:conversationId', element: <Harness /> },
      { path: '/agents', element: null },
    ],
    {
      initialEntries,
      initialIndex,
    },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}

beforeEach(() => {
  mockPrefetchMessages.mockClear();
  mockRefetchStartup.mockReset().mockResolvedValue({});
  mockRefetchEndpoints.mockReset();
  mockStartupQuery = {
    data: mockConfig,
    dataUpdatedAt: 1000,
    isError: false,
    refetch: mockRefetchStartup,
  };
  mockDefaultSpec = undefined;
  mockQuerySettings = () => ({});
  mockNewConversation.mockClear();
  mockEndpointsQuery = {
    data: mockConfig,
    isLoading: false,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  mockConversation = { conversationId: 'chat-a' };
  mockHasSetConversation.current = true;
  mockAssistantListMap = {};
  mockFetchConversation.mockImplementation(async (id: string) => ({ conversationId: id }));
});

it('reconciles Back and Forward with each route, including new chat', async () => {
  const { router } = setup(['/c/new', '/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('new'));
  await act(async () => {
    await router.navigate(1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
});

it('starts loading the routed conversation messages before the conversation record resolves', async () => {
  mockFetchConversation.mockImplementation(() => new Promise(() => {}));
  setup(['/c/chat-b']);
  await waitFor(() => expect(mockPrefetchMessages).toHaveBeenCalledWith('chat-b', true));
  expect(screen.queryByTestId('composer')).not.toHaveTextContent('chat-b');
});

it('does not reset a new conversation when its server id arrives before the URL', async () => {
  mockConversation = { conversationId: 'new' };
  const { router } = setup(['/c/new']);
  act(() => {
    mockConversation = { conversationId: 'created-chat' };
    mockSetConversation();
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  await act(async () => {
    await router.navigate('/c/created-chat', { replace: true });
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(mockFetchConversation).not.toHaveBeenCalled();
});

it('reuses the full cached record when returning through history', async () => {
  const { client, router } = setup(['/c/chat-b', '/c/chat-a']);
  client.setQueryData(['conversation', 'chat-b'], {
    conversationId: 'chat-b',
    model: 'saved-model',
  });
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() =>
    expect(mockConversation).toMatchObject({ conversationId: 'chat-b', model: 'saved-model' }),
  );
  expect(mockFetchConversation).not.toHaveBeenCalled();
});

it('keeps the departing composer mounted but hidden until the destination record arrives', async () => {
  let resolveRecord: (value: Partial<TConversation>) => void = () => {};
  mockFetchConversation.mockReturnValue(
    new Promise<Partial<TConversation>>((resolve) => {
      resolveRecord = resolve;
    }),
  );
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  const composer = screen.getByTestId('composer');
  await act(async () => {
    await router.navigate(-1);
  });
  expect(screen.getByTestId('composer')).toBe(composer);
  expect(composer).not.toBeVisible();
  await act(async () => {
    resolveRecord({ conversationId: 'chat-b' });
  });
  await waitFor(() => expect(composer).toBeVisible());
  expect(composer).toHaveTextContent('chat-b');
});

it('ignores a response for a route left while its record was loading', async () => {
  let resolveRecord: (value: Partial<TConversation>) => void = () => {};
  mockFetchConversation.mockReturnValue(
    new Promise<Partial<TConversation>>((resolve) => {
      resolveRecord = resolve;
    }),
  );
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await act(async () => {
    await router.navigate(1);
  });
  await act(async () => {
    resolveRecord({ conversationId: 'chat-b' });
  });
  expect(screen.getByTestId('composer')).toHaveTextContent('chat-a');
  expect(mockNewConversation).not.toHaveBeenCalled();
});

it('allows retry after a failed history load without replacing the departing draft', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockFetchConversation.mockRejectedValueOnce(new Error('offline'));
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByRole('alert');
  expect(mockConversation?.conversationId).toBe('chat-a');
  expect(screen.getByTestId('composer')).not.toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  await waitFor(() => expect(screen.getByTestId('composer')).toBeVisible());
  expect(mockConversation?.conversationId).toBe('chat-b');
  expect(consoleError).toHaveBeenCalledWith(new Error('offline'));
});

it('waits for the conversation record even when assistant catalogs are already loaded', async () => {
  mockAssistantListMap = { assistants: {}, azureAssistants: {} };
  mockFetchConversation.mockReturnValue(new Promise(() => {}));
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(mockConversation?.conversationId).toBe('chat-a');
  expect(screen.getByTestId('composer')).not.toBeVisible();
});

it('reconciles a remounted chat route with conversation state retained by the shell', async () => {
  setup(['/c/chat-b']);
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
  expect(mockFetchConversation).toHaveBeenCalledWith('chat-b');
});

it('renders a cold new-chat composer while configuration and endpoint metadata are pending', async () => {
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockStartupQuery = { data: undefined, isError: false, refetch: mockRefetchStartup };
  mockEndpointsQuery = {
    data: undefined,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  setup(['/c/new']);
  const input = screen.getByRole('textbox', { name: 'Draft' });
  fireEvent.change(input, { target: { value: 'Written before startup finishes' } });
  expect(input).toHaveValue('Written before startup finishes');
  expect(mockNewConversation).not.toHaveBeenCalled();
  act(() => {
    mockStartupQuery = {
      data: mockConfig,
      dataUpdatedAt: 1000,
      isError: false,
      refetch: mockRefetchStartup,
    };
    mockEndpointsQuery = {
      data: mockConfig,
      isLoading: false,
      isError: false,
      refetch: mockRefetchEndpoints,
    };
    mockSetConversation();
  });
  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(input).toHaveValue('Written before startup finishes');
});

it('does not hide a restored chat behind unrelated catalog loading', () => {
  mockEndpointsQuery = {
    data: mockConfig,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  setup(['/c/chat-a']);
  expect(screen.getByTestId('composer')).toBeVisible();
  expect(mockNewConversation).not.toHaveBeenCalled();
});

it('keeps the pane mounted and defers resume until its record, before configuration', async () => {
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockStartupQuery = { data: undefined, isError: false, refetch: mockRefetchStartup };
  mockEndpointsQuery = {
    data: undefined,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  let resolveRecord!: (value: Partial<TConversation>) => void;
  mockFetchConversation.mockReturnValue(
    new Promise((resolve) => {
      resolveRecord = resolve;
    }),
  );
  setup(['/c/cold-history']);
  const pane = screen.getByTestId('composer');
  expect(pane).not.toBeVisible();
  expect(mockFetchConversation).toHaveBeenCalledWith('cold-history');
  expect(pane).toHaveAttribute('data-history-ready', 'false');
  await act(async () => resolveRecord({ conversationId: 'cold-history', model: 'saved-model' }));
  await waitFor(() => expect(pane).toHaveAttribute('data-history-ready', 'true'));
  expect(pane).not.toBeVisible();
  expect(mockNewConversation).not.toHaveBeenCalled();
  act(() => {
    mockStartupQuery = {
      data: mockConfig,
      dataUpdatedAt: 1000,
      isError: false,
      refetch: mockRefetchStartup,
    };
    mockEndpointsQuery = {
      data: mockConfig,
      isLoading: false,
      isError: false,
      refetch: mockRefetchEndpoints,
    };
    mockSetConversation();
  });
  await waitFor(() => expect(pane).toBeVisible());
  expect(screen.getByTestId('composer')).toBe(pane);
  expect(mockConversation).toMatchObject({ conversationId: 'cold-history', model: 'saved-model' });
});

it.each(['startup', 'endpoints'] as const)(
  'exposes retry for a failed %s query on a pending saved route',
  async (failed) => {
    mockConversation = null;
    mockHasSetConversation.current = false;
    if (failed === 'startup')
      mockStartupQuery = { ...mockStartupQuery, data: undefined, isError: true };
    else mockEndpointsQuery = { ...mockEndpointsQuery, data: undefined, isError: true };
    setup(['/c/cold-failure']);
    await waitFor(() => expect(mockFetchConversation).toHaveBeenCalledWith('cold-failure'));
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByTestId('composer')).not.toBeVisible();
    const retry = failed === 'startup' ? mockRefetchStartup : mockRefetchEndpoints;
    retry.mockImplementation(() => {
      if (failed === 'startup')
        mockStartupQuery = { ...mockStartupQuery, data: mockConfig, isError: false };
      else mockEndpointsQuery = { ...mockEndpointsQuery, data: mockConfig, isError: false };
      mockSetConversation();
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('composer')).toBeVisible());
    expect(mockConversation).toMatchObject({ conversationId: 'cold-failure' });
  },
);

it.each([
  ['is set up again with the voice the fresh config names', '', 2, false],
  ['is left to the person who has started typing', 'Hello', 1, false],
  ['is left to the person who has already sent', '', 1, true],
])('a new chat set up from the device copy %s', (_case, typed, setups, sent) => {
  mockNewConversation.mockImplementation(({ preset }: NewConversation) => {
    mockConversation = { conversationId: 'new', ...preset };
    mockSetConversation();
  });
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockDefaultSpec = { name: 'old-voice', preset: { agent_id: 'agent_old' } };
  mockStartupQuery = { ...mockStartupQuery, data: {}, dataUpdatedAt: 1 };
  const composer = document.createElement('textarea');
  composer.id = mainTextareaId;
  document.body.appendChild(composer);
  setup(['/c/new']);
  composer.value = typed;
  if (sent) {
    getDefaultStore().set(submissionByIndex(0), {
      userMessage: { messageId: 'm1', text: 'hi' },
    } as TSubmission);
  }

  act(() => {
    mockDefaultSpec = { name: 'new-voice', preset: { agent_id: 'agent_new' } };
    mockStartupQuery = { ...mockStartupQuery, data: {}, dataUpdatedAt: 1000 };
    mockSetConversation();
  });
  composer.remove();
  getDefaultStore().set(submissionByIndex(0), null);

  expect(mockNewConversation).toHaveBeenCalledTimes(setups);
});

/* TENANT-ONLY: the picker switch governs the installation's voices; a person's own agents start from their page. */
it.each([
  ['an agent of the person’s own', `own-${'a'.repeat(24)}`, `own-${'a'.repeat(24)}`],
  ['another voice', 'work', 'vera'],
])('with the voice picker off, a link to %s opens %s', async (_what, asked, opened) => {
  const spec = (name: string) => ({ name, preset: { endpoint: 'agents' } });
  mockQuerySettings = (params) => params;
  mockDefaultSpec = spec('vera');
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockStartupQuery = {
    ...mockStartupQuery,
    data: { voicePicker: false, modelSpecs: { list: [spec('vera'), spec(asked)] } },
  };

  setup([`/c/new?spec=${asked}`]);

  await waitFor(() => expect(mockNewConversation).toHaveBeenCalled());
  expect(mockNewConversation.mock.calls[0][0].preset).toMatchObject({ spec: opened });
});

/* TENANT-ONLY */
it.each([
  ['is not here opens a new chat with the first agent, and says so once', false],
  ['the config in hand did not have yet opens it, once the config is read again', true],
])('a link to an agent of one’s own that %s', async (_what, there) => {
  const spec = (name: string, extra: object = {}) => ({
    name,
    label: name,
    preset: { endpoint: 'agents' },
    ...extra,
  });
  const linked = `own-${'d'.repeat(24)}`;
  mockShowToast.mockClear();
  mockQuerySettings = (params) => params;
  /* The last one picked is not what stands in for it. */
  mockDefaultSpec = spec('work');
  mockConversation = null;
  mockHasSetConversation.current = false;
  const list = [spec('work'), spec('vera', { softDefault: true })];
  mockStartupQuery = {
    ...mockStartupQuery,
    data: { voicePicker: true, modelSpecs: { list } },
  };
  mockRefetchStartup.mockImplementation(async () => {
    if (there) {
      mockStartupQuery = {
        ...mockStartupQuery,
        data: { voicePicker: true, modelSpecs: { list: [...list, spec(linked)] } },
        dataUpdatedAt: 2000,
      };
    }
  });
  setup([`/c/new?spec=${linked}`]);

  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(mockRefetchStartup).toHaveBeenCalledTimes(1);
  expect(mockNewConversation.mock.calls[0][0].preset).toMatchObject({
    spec: there ? linked : 'vera',
  });
  expect(mockShowToast.mock.calls.map(([toast]) => toast.message)).toEqual(
    there ? [] : ['com_own_agents_new_chat_instead'],
  );
});

/* TENANT-ONLY: with one builder a link to an agent the person is not offered leads to the Agents page. */
it.each([
  ['one that is gone from their list', 'agent_shared', true, '/agents'],
  ['one marked as offered nowhere', 'agent_old', true, '/agents'],
  ['one of theirs', 'agent_listed', true, '/c/new'],
  ['any, with the old builder', 'agent_shared', false, '/c/new'],
])('a link to %s opens %s', async (_what, asked, ownAgents, opened) => {
  mockStartupQuery = { ...mockStartupQuery, data: ownAgents ? { ownAgents: true } : {} };
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockAgentsMap = { agent_listed: {}, agent_old: { notOffered: true } };

  const { router } = setup([`/c/new?agent_id=${asked}`]);

  await waitFor(() => expect(router.state.location.pathname).toBe(opened));
  /* Setting a chat up writes the address, which would take the redirect back. */
  expect(mockNewConversation.mock.calls.length === 0).toBe(opened === '/agents');
  mockAgentsMap = {};
});
