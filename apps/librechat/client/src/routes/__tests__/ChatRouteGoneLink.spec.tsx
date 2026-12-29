/**
 * TENANT-ONLY. A link to an agent of one's own that is not here, with the real query-parameter hook mounted beside the
 * route as the composer mounts it: nothing sets the chat up on the missing agent again, and the address stops naming it.
 */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import type { TConversation, TPreset } from 'librechat-data-provider';
import useQueryParams from '~/hooks/Input/useQueryParams';
import { startupConfigKey } from '~/data-provider';
import ChatRoute from '../ChatRoute';

const spec = (name: string, extra: object = {}) => ({
  name,
  label: name,
  preset: { endpoint: 'agents', agent_id: `agent_${name}` },
  ...extra,
});
const mockStartup = {
  data: { modelSpecs: { list: [spec('vera', { softDefault: true })] } },
  dataUpdatedAt: 1000,
  isError: false,
  refetch: jest.fn(async () => undefined),
};
const mockEndpoints = { data: { agents: {} }, isLoading: false, isError: false };
const mockHasSetConversation = { current: false };
let mockConversation: Partial<TConversation> | null = null;
let mockRender = () => {};
const mockNewConversation = jest.fn();
const mockSetUp = jest.fn();
const mockShowToast = jest.fn();

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => undefined,
  useRecoilCallback: () => () => {},
}));
jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    modularChat: 'modularChat',
    availableTools: 'availableTools',
    useCreateConversationAtom: () => ({
      conversation: mockConversation,
      hasSetConversation: mockHasSetConversation,
    }),
  },
}));
jest.mock('~/store/temporary', () => ({ __esModule: true, default: {} }));
jest.mock('../useAuthRedirect', () => ({
  __esModule: true,
  default: () => ({ isAuthenticated: true, roles: { USER: {} } }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetModelsQuery: () => ({ data: {} }),
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  usePrefetchConversationMessages: () => {},
  useGetStartupConfig: () => mockStartup,
  useGetEndpointsQuery: () => mockEndpoints,
  useGetAgentByIdQuery: () => ({ data: null }),
  useGetPresetsQuery: () => ({ data: [], isFetched: true }),
  useProjectQuery: () => ({}),
  useGetConvoIdQuery: () => ({}),
}));
jest.mock('~/hooks', () => ({
  useAssistantListMap: () => ({}),
  useIdChangeEffect: () => {},
  useAppStartup: () => {},
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useAgentsMap: () => ({}),
  useDefaultConvo: () => () => ({}),
  useSubmitMessage: () => ({ submitMessage: () => true }),
  /* As `useNewConvo` does it: the chat is set, and the address keeps what it held. */
  useNewConvo: () => {
    const { useNavigate, useSearchParams } = jest.requireActual('react-router-dom');
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    return {
      newConversation: (options: { preset?: Partial<TPreset> }) => {
        mockSetUp(options);
        mockConversation = { conversationId: 'new', ...(options.preset as object) };
        const search = searchParams.toString();
        navigate(`/c/new${search ? `?${search}` : ''}`, { replace: true });
        mockRender();
      },
    };
  },
}));
jest.mock('~/Providers', () => ({
  ToolCallsMapProvider: ({ children }: { children: React.ReactNode }) => children,
  useAgentsMapContext: () => ({}),
  useChatContext: () => ({ conversation: mockConversation, newConversation: mockNewConversation }),
  useChatFormContext: () => ({
    setValue: () => {},
    getValues: () => '',
    handleSubmit: () => () => {},
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/components/Chat/ChatView', () => ({
  __esModule: true,
  default: () => <MockComposer />,
}));

function MockComposer() {
  const textAreaRef = React.useRef<HTMLTextAreaElement>(null);
  useQueryParams({ textAreaRef });
  return <textarea ref={textAreaRef} aria-label="Draft" />;
}

function Harness() {
  const [, update] = React.useReducer((n: number) => n + 1, 0);
  mockRender = update;
  return <ChatRoute />;
}

it('keeps the new chat on the first agent, with an address that names the missing one no more', async () => {
  jest.useFakeTimers();
  const client = new QueryClient();
  client.setQueryData(startupConfigKey(true), mockStartup.data);
  const router = createMemoryRouter([{ path: '/c/:conversationId', element: <Harness /> }], {
    initialEntries: [`/c/new?spec=own-${'d'.repeat(24)}`],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(mockSetUp).toHaveBeenCalled());
  /* The hook reads the address on a timer. */
  await act(async () => jest.advanceTimersByTime(2000));
  jest.useRealTimers();

  expect(mockSetUp.mock.calls.map(([options]) => options.preset.spec)).toEqual(['vera']);
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(router.state.location.search).toBe('');
});
