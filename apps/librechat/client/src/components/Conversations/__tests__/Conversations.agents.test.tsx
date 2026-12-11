import React, { createRef } from 'react';
import { render, screen, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { List } from 'react-virtualized';
import type { TConversation } from 'librechat-data-provider';
import type { TenantRunCounts } from '~/hooks/useTenantRunPanel';
import { RUNS_COUNTS_KEY } from '~/hooks/useTenantRunPanel';
import Conversations from '../Conversations';
import store from '~/store';

jest.mock('react-virtualized', () => {
  const actual = jest.requireActual('react-virtualized');
  return {
    ...actual,
    CellMeasurer: ({
      children,
    }: {
      children: (opts: { registerChild: () => void }) => React.ReactNode;
    }) => children({ registerChild: () => {} }),
    List: ({
      rowRenderer,
      rowCount,
    }: {
      rowRenderer: (opts: {
        index: number;
        key: string;
        style: object;
        parent: object;
      }) => React.ReactNode;
      rowCount: number;
    }) => (
      <div data-testid="virtual-list">
        {Array.from({ length: rowCount }, (_, i) =>
          rowRenderer({ index: i, key: `row-${i}`, style: {}, parent: {} }),
        )}
      </div>
    ),
  };
});

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      search: atom({ key: 'test-conversations-agents-search', default: { query: '' } }),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useElementSize: () => ({ ref: jest.fn(), width: 300, height: 600 }),
  useOuterScrollWindow: () => ({
    ref: jest.fn(),
    height: 600,
    scrollTop: 0,
    isOnScreen: () => true,
  }),
  TranslationKeys: {},
}));

jest.mock('@librechat/client', () => ({
  buttonVariants: () => '',
  Spinner: () => <div data-testid="spinner" />,
  useMediaQuery: () => false,
  useRemScale: () => 1,
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({ data: undefined }),
  useRunningConversationsQuery: () => [],
  useAssignConversationToProjectMutation: () => ({ mutate: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
}));

/** One date group holding every unpinned chat, so a chat drawn twice shows. */
jest.mock('~/utils', () => ({
  groupConversations: (convos: TConversation[], options: { includePinned?: boolean }) => {
    const rows = convos.filter((c) => options.includePinned === true || c.pinned !== true);
    return rows.length > 0 ? [['com_ui_date_today', rows]] : [];
  },
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

jest.mock('../Convo', () => ({
  __esModule: true,
  default: ({ conversation }: { conversation: TConversation }) => (
    <div data-testid="convo">{conversation.title}</div>
  ),
}));

const convo = (id: string, extra: Partial<TConversation> = {}) =>
  ({ conversationId: id, title: id, endpoint: 'openAI', ...extra }) as unknown as TConversation;

const counts = (conversationId: string, rest: Partial<TenantRunCounts>): TenantRunCounts => ({
  conversationId,
  live: 0,
  waiting: 0,
  unseenEnded: 0,
  ...rest,
});

/** The server's attention order: waiting, then working, then done. */
const ATTENTION: TenantRunCounts[] = [
  counts('waits', { live: 1, waiting: 1 }),
  counts('works', { live: 1 }),
  counts('done', { unseenEnded: 1 }),
];

const ALL = [
  convo('plain-1'),
  convo('done'),
  convo('works'),
  convo('plain-2'),
  convo('waits'),
  convo('pinned-agent', { pinned: true }),
];

let queryClient: QueryClient;

const renderList = (conversations: TConversation[], query = '') =>
  render(
    <QueryClientProvider client={queryClient}>
      <DndProvider backend={HTML5Backend}>
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.search, {
              query,
              enabled: true,
              debouncedQuery: query,
              isSearching: query !== '',
              isTyping: false,
            });
          }}
        >
          <Conversations
            conversations={conversations}
            moveToTop={jest.fn()}
            toggleNav={jest.fn()}
            containerRef={createRef<List>()}
            loadMoreConversations={jest.fn()}
            isLoading={false}
            isSearchLoading={false}
            isChatsExpanded={true}
            setIsChatsExpanded={jest.fn()}
            scrollViewport={null}
            scrollContent={null}
          />
        </RecoilRoot>
      </DndProvider>
    </QueryClientProvider>,
  );

const drawn = () => screen.getAllByTestId('convo').map((node) => node.textContent);

describe('Conversations: the group with agents', () => {
  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('floats above the date groups, waiting then working then done, without repeats', () => {
    queryClient.setQueryData(RUNS_COUNTS_KEY, [
      ...ATTENTION,
      counts('pinned-agent', { live: 1 }),
      counts('not-loaded', { live: 1 }),
    ]);
    renderList(ALL);

    const headers = screen.getAllByRole('heading', { level: 2 });
    expect(headers.map((h) => h.textContent)).toEqual(['com_ui_agents_group', 'com_ui_date_today']);
    // The group's header is not a date: it does not announce one.
    expect(headers[0]).not.toHaveAttribute('aria-label');
    expect(drawn()).toEqual(['waits', 'works', 'done', 'plain-1', 'plain-2']);
  });

  it('does not pull a pinned conversation out of the pinned section', () => {
    queryClient.setQueryData(RUNS_COUNTS_KEY, [counts('pinned-agent', { live: 1 })]);
    renderList(ALL);

    expect(screen.queryByText('com_ui_agents_group')).not.toBeInTheDocument();
    expect(drawn()).toEqual(['plain-1', 'done', 'works', 'plain-2', 'waits']);
  });

  it('draws no group under an active search query', () => {
    queryClient.setQueryData(RUNS_COUNTS_KEY, ATTENTION);
    renderList(ALL, 'plain');

    expect(screen.queryByText('com_ui_agents_group')).not.toBeInTheDocument();
    /** Search hides the pinned section, so a matching pin stays in the results (upstream, v0.8.8). */
    expect(drawn()).toEqual(['plain-1', 'done', 'works', 'plain-2', 'waits', 'pinned-agent']);
  });

  it('draws no group when nothing has agents, and updates when the counts change', async () => {
    renderList(ALL);
    expect(screen.queryByText('com_ui_agents_group')).not.toBeInTheDocument();

    await act(async () => {
      queryClient.setQueryData(RUNS_COUNTS_KEY, [counts('works', { live: 1 })]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByText('com_ui_agents_group')).toBeInTheDocument();
    expect(drawn()[0]).toBe('works');
    expect(drawn().filter((title) => title === 'works')).toHaveLength(1);
  });
});
