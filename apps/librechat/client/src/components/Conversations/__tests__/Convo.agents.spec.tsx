import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { TConversation } from 'librechat-data-provider';
import type { TenantRunCounts } from '~/hooks/useTenantRunPanel';
import { RUNS_COUNTS_KEY } from '~/hooks/useTenantRunPanel';

const STRINGS: Record<string, string> = {
  com_ui_conversation_label: '{{title}} conversation',
  com_ui_conversation_label_shared: '{{title}} conversation, shared link active',
  com_ui_agents_count_other: '{{0}} agents',
  com_ui_agents_count_one: '1 agent',
  com_ui_agents_state_waiting: 'Waiting for you',
  com_ui_agents_state_working: 'Working',
  com_ui_agents_state_finished: 'Finished',
  com_ui_agents_row_label: '{{0}}. {{1}}, {{2}}.',
  com_ui_untitled: 'Untitled',
};

const mockLocalize = (key: string, options?: Record<string, unknown>) =>
  (STRINGS[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name]));

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  useToastContext: () => ({ showToast: jest.fn() }),
  Spinner: () => <div data-testid="spinner" />,
  TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => mockLocalize,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useShiftKey: () => false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: true } }),
  useUpdateConversationMutation: () => ({ mutateAsync: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('react-router-dom', () => ({
  useParams: () => ({ conversationId: 'active-convo' }),
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => [],
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    allConversationsSelector: 'allConversationsSelector',
    conversationIdByIndex: () => 'conversationIdByIndex',
  },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  logger: { error: jest.fn() },
  setDocumentTitle: jest.fn(),
  isConversationUnseen: () => false,
  hasRealTitle: (title: string) => !!title && title !== 'New Chat',
}));

jest.mock('../ConvoOptions', () => ({
  ConvoOptions: () => <div data-testid="convo-options" />,
}));

jest.mock('../ConversationEndpointIcon', () => ({
  __esModule: true,
  default: () => <div data-testid="convo-icon" />,
}));

/** Counts how often the row's link renders, to tell a re-render from a skipped one. */
const mockLinkRenders = jest.fn();
jest.mock('../ConvoLink', () => {
  const Actual = jest.requireActual('../ConvoLink').default;
  return {
    __esModule: true,
    default: (props: Record<string, unknown>) => {
      mockLinkRenders();
      return <Actual {...props} />;
    },
  };
});

import Conversation from '../Convo';

const A = 'convo-a';
const B = 'convo-b';

const convo = (id: string, extra: Partial<TConversation> = {}) =>
  ({ conversationId: id, title: `Title ${id}`, ...extra }) as unknown as TConversation;

const counts = (conversationId: string, rest: Partial<TenantRunCounts>): TenantRunCounts => ({
  conversationId,
  live: 0,
  waiting: 0,
  unseenEnded: 0,
  ...rest,
});

let queryClient: QueryClient;

/** The query cache notifies its observers on a later tick, so a change is awaited inside act. */
const setCounts = (entries: TenantRunCounts[]) =>
  act(async () => {
    queryClient.setQueryData(RUNS_COUNTS_KEY, entries);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const renderRow = (conversation: TConversation) => {
  const props = { retainView: jest.fn(), toggleNav: jest.fn() };
  const tree = (
    <QueryClientProvider client={queryClient}>
      <DndProvider backend={HTML5Backend}>
        <Conversation conversation={conversation} {...props} />
      </DndProvider>
    </QueryClientProvider>
  );
  return { ...render(tree), tree };
};

const rowOf = () => screen.getByTestId('convo-item');

describe('conversation row agents mark', () => {
  beforeEach(() => {
    mockLinkRenders.mockClear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('draws the count, the waiting pill and the warning rule, then clears with the counts', async () => {
    await setCounts([counts(A, { live: 1, waiting: 1 })]);
    renderRow(convo(A));

    expect(screen.getByText('1 agent')).toBeInTheDocument();
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    expect(rowOf().className).toContain('before:bg-status-warning');
    expect(rowOf().className).not.toContain('md:h-9');
    expect(
      screen.getByRole('button', { name: 'Title convo-a. 1 agent, Waiting for you.' }),
    ).toBeInTheDocument();

    await setCounts([]);

    expect(screen.queryByText('1 agent')).not.toBeInTheDocument();
    expect(screen.queryByText('Waiting for you')).not.toBeInTheDocument();
    expect(rowOf().className).not.toContain('before:bg-status-warning');
    expect(rowOf().className).toContain('md:h-9');
  });

  it('keeps the icon in one fixed slot whether or not the row carries the agents mark', async () => {
    await setCounts([counts(A, { live: 1 })]);
    const marked = renderRow(convo(A));
    const markedSlot = marked.container.querySelector('[data-testid="convo-icon-slot"]');
    marked.unmount();
    await setCounts([]);
    const plain = renderRow(convo(A));
    const plainSlot = plain.container.querySelector('[data-testid="convo-icon-slot"]');

    expect(markedSlot).toHaveClass('size-5', 'shrink-0');
    expect(plainSlot?.className).toBe(markedSlot?.className);
    expect(plainSlot?.parentElement?.className).toBe(markedSlot?.parentElement?.className);
  });

  it('lets the warning rule win on the active row', async () => {
    await setCounts([counts('active-convo', { live: 1, waiting: 1 })]);
    renderRow(convo('active-convo'));

    expect(rowOf().className).toContain('before:bg-status-warning');
    expect(rowOf().className).not.toContain('before:bg-text-primary');
  });

  it('never marks a row for a run of another conversation', async () => {
    await setCounts([counts(B, { live: 2, waiting: 1 })]);
    renderRow(convo(A));

    expect(screen.queryByText(/agent/)).not.toBeInTheDocument();
    expect(screen.queryByText('Waiting for you')).not.toBeInTheDocument();
  });

  it('shows the working pill for a live agent, with the agent loader and no stock spinner', async () => {
    await setCounts([counts(A, { live: 3 })]);
    const { container } = renderRow(convo(A));

    expect(screen.getByText('3 agents')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
    expect(rowOf().className).not.toContain('before:bg-status-warning');
    expect(container.querySelector('[data-testid="agent-loader"]')).not.toBeNull();
    expect(container.querySelector('.animate-spin, .motion-safe\\:animate-spin')).toBeNull();
  });

  it('shows the finished pill when only an unopened ended agent is left', async () => {
    await setCounts([counts(A, { unseenEnded: 1 })]);
    renderRow(convo(A));

    expect(screen.getByText('1 agent')).toBeInTheDocument();
    expect(screen.getByText('Finished')).toBeInTheDocument();
  });

  it('keeps the shared-link announcement in the row label', async () => {
    await setCounts([counts(A, { live: 1 })]);
    renderRow(convo(A, { isShared: true }));

    expect(
      screen.getByRole('button', {
        name: 'Title convo-a conversation, shared link active. 1 agent, Working.',
      }),
    ).toBeInTheDocument();
  });

  it('keeps the plain label and row height for a conversation without agents', async () => {
    await setCounts([counts(B, { live: 1 })]);
    renderRow(convo(A));

    expect(screen.getByRole('button', { name: 'Title convo-a conversation' })).toBeInTheDocument();
    expect(rowOf().className).toContain('h-12');
    expect(rowOf().className).toContain('md:h-9');
  });
});

describe('memoised row and its own counts', () => {
  beforeEach(() => {
    mockLinkRenders.mockClear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('re-renders when its own counts change and not when another conversation changes', async () => {
    await setCounts([counts(A, { live: 1 })]);
    const { rerender, tree } = renderRow(convo(A));
    const first = mockLinkRenders.mock.calls.length;
    expect(screen.getByText('Working')).toBeInTheDocument();

    // Same props: the memo comparison skips the row.
    rerender(tree);
    expect(mockLinkRenders.mock.calls.length).toBe(first);

    // Another conversation's counts move: the row's selected slice is unchanged.
    await setCounts([counts(A, { live: 1 }), counts(B, { waiting: 2, live: 2 })]);
    expect(mockLinkRenders.mock.calls.length).toBe(first);

    // Its own counts move: it draws again, with the new state.
    await setCounts([counts(A, { live: 1, waiting: 1 }), counts(B, { waiting: 2, live: 2 })]);
    expect(mockLinkRenders.mock.calls.length).toBeGreaterThan(first);
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
  });
});
