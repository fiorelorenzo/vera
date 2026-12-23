import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { RecoilRoot } from 'recoil';
import { ContentTypes } from 'librechat-data-provider';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { TMessageContentParts } from 'librechat-data-provider';
import ContentParts from '../ContentParts';
import { BrowserSessionCards } from '../ToolResultCards/BrowserSessions';

/** The question cards poll the head through a query client this spec does not mount (`Asks/__tests__`). */
jest.mock('~/components/Chat/Asks/AskStack', () => ({ __esModule: true, default: () => null }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string>) => {
    if (key === 'com_ui_ran_n_actions') {
      return `Ran ${values?.[0]} actions`;
    }
    if (key === 'com_ui_running_n_actions') {
      return `Running ${values?.[0]} actions`;
    }
    return key;
  },
  useExpandCollapse: (isExpanded: boolean) => ({
    style: { display: 'grid', gridTemplateRows: isExpanded ? '1fr' : '0fr' },
    ref: { current: null },
  }),
  useLazyCollapseBody: jest.requireActual('@librechat/chat/react').useLazyCollapseBody,
  useProgress: (initial: number) => (initial >= 1 ? 1 : initial),
  scheduleMessageContentLayoutReconcile: jest.fn(() => jest.fn()),
}));

jest.mock('~/hooks/MCP', () => {
  const mcpServerNames: string[] = [];
  return {
    useMCPConnectors: () => new Map(),
    resolveConnector: jest.requireActual('~/hooks/MCP/useMCPConnectors').resolveConnector,
    useMCPServerNames: () => mcpServerNames,
    useMCPServerTitles: () => new Map(),
  };
});

jest.mock('../ToolOutput', () => ({
  StackedToolIcons: () => <span data-testid="stacked-icons" />,
  getMCPServerName: () => '',
  ToolIcon: () => <span data-testid="tool-icon" />,
  getToolIconType: () => 'mcp',
  isError: () => false,
}));

jest.mock('../ToolCallInfo', () => ({
  __esModule: true,
  default: () => <div data-testid="tool-call-info" />,
}));

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({ onClick, finishedText }: { onClick?: () => void; finishedText?: string }) => (
    <div data-testid="progress-text" onClick={onClick}>
      {finishedText}
    </div>
  ),
}));

jest.mock('lucide-react', () => ({
  ...jest.requireActual('lucide-react'),
  ChevronDown: () => <span>{'chevron'}</span>,
  TriangleAlert: () => <span>{'alert'}</span>,
  Users: () => <span>{'users'}</span>,
}));

/** Moved components read the localizer from the package, so it delegates to the `~/hooks` mock. */
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => jest.requireMock('~/hooks').useLocalize(),
  useMediaQuery: () => false,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button {...props}>{children}</button>
  ),
}));

jest.mock('../Parts', () => ({
  AttachmentGroup: () => <div data-testid="attachment-group" />,
  ExecuteCode: () => <div />,
  ImageGen: () => <div />,
  AgentUpdate: () => <div />,
  EmptyText: () => <div data-testid="empty-text" />,
  Reasoning: () => <div />,
  ReasoningCompact: () => <div />,
  Summary: () => <div />,
  Text: ({ text }: { text?: string }) => <div data-testid="text">{text}</div>,
  MemoryCall: () => <div />,
}));

jest.mock('../MemoryArtifacts', () => ({ __esModule: true, default: () => <div /> }));

/** Counts who asks the context for cards: a part, group or phase that holds no browser call must never. */
jest.mock('../ToolResultCards/BrowserSessions', () => {
  const actual = jest.requireActual('../ToolResultCards/BrowserSessions');
  return { ...actual, BrowserSessionCards: jest.fn(actual.BrowserSessionCards) };
});

/** The card's own drawing is tested in ToolResultCards; here it only says which session it holds and where it is. */
jest.mock('../ToolResultCards/BrowserSessionCard', () => ({
  BrowserSessionCard: ({
    session,
    streaming,
  }: {
    session: { server: string; steps: unknown[] };
    streaming: boolean;
  }) => (
    <div
      data-testid="browser-card"
      data-server={session.server}
      data-steps={session.steps.length}
      data-streaming={String(streaming)}
    />
  ),
}));

jest.mock('~/utils', () => {
  const actual = jest.requireActual('~/utils');
  return {
    ...actual,
    cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
    logger: { error: jest.fn() },
  };
});

const call = (id: string, name: string, output = 'ok'): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: { id, name, args: '{}', output, progress: output ? 1 : 0.1 },
  }) as unknown as TMessageContentParts;

const browser = (id: string, output?: string) => call(id, 'take_snapshot_mcp_browser', output);
const seaview = (id: string) => call(id, 'click_mcp_browser-seaview');
const linear = (id: string) => call(id, 'list_issues_mcp_linear-example', '');
const text = (value: string): TMessageContentParts =>
  ({ type: ContentTypes.TEXT, text: value }) as unknown as TMessageContentParts;
const phase = (start: number, end: number, label: string): TMessageContentParts =>
  ({
    type: ContentTypes.ACTIVITY_LABEL,
    [ContentTypes.ACTIVITY_LABEL]: label,
    activity_label_type: 'phase',
    activity_start_index: start,
    activity_end_index: end,
    activity_count: end - start,
    pending: false,
  }) as unknown as TMessageContentParts;

const baseProps = {
  messageId: 'msg1',
  isCreatedByUser: false,
  isLast: true,
  isSubmitting: false,
  showThinking: false,
  isLatestMessage: true,
};

const queryClient = new QueryClient();

/** The thread reads stored subagent hints through a query, so every render sits in a client. */
function Providers({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>{children}</RecoilRoot>
    </QueryClientProvider>
  );
}

const renderParts = (content: TMessageContentParts[], props = {}) =>
  render(
    <Providers>
      <ContentParts {...baseProps} {...props} content={content} />
    </Providers>,
  );

const cardsOf = () => screen.queryAllByTestId('browser-card');

describe('ContentParts: one browser card per profile per message', () => {
  it('draws a lone call of a browser mount with its card right after the call row', () => {
    renderParts([browser('a')]);
    const cards = cardsOf();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute('data-server', 'browser');
    expect(cards[0]).toHaveAttribute('data-steps', '1');
    const row = screen.getByTestId('tool-call');
    expect(row.nextElementSibling).toBe(cards[0]);
  });

  it('draws no card for a message with no browser call, nor for another server whose name starts alike', () => {
    renderParts([linear('a'), call('b', 'click_mcp_browserless')]);
    expect(cardsOf()).toHaveLength(0);
  });

  it('draws a group of calls with one card outside the fold, however many calls the group holds', () => {
    renderParts([browser('a'), browser('b'), browser('c')]);
    const cards = cardsOf();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute('data-steps', '3');
    expect(
      within(screen.getByTestId('tool-call-group-panel')).queryByTestId('browser-card'),
    ).toBeNull();
    // Opening the group does not draw a second one.
    fireEvent.click(screen.getByRole('button', { name: /Ran 3 actions/ }));
    expect(cardsOf()).toHaveLength(1);
    expect(
      within(screen.getByTestId('tool-call-group-panel')).queryByTestId('browser-card'),
    ).toBeNull();
  });

  it('draws one card for a profile used in two groups, at the first, holding the calls of both', () => {
    renderParts([browser('a'), browser('b'), text('between'), browser('c'), browser('d')]);
    const cards = cardsOf();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute('data-steps', '4');
    const groups = screen.getAllByTestId('tool-call-group-panel');
    expect(groups).toHaveLength(2);
    expect(groups[0].parentElement?.contains(cards[0]) && !groups[0].contains(cards[0])).toBe(true);
    expect(groups[1].parentElement?.contains(cards[0])).toBe(false);
  });

  it('draws one card per profile when a turn works in two, each at its own first call', () => {
    renderParts([
      browser('a'),
      browser('b'),
      text('then the other profile'),
      seaview('c'),
      call('d', 'take_snapshot_mcp_browser-seaview'),
      text('and back'),
      browser('e'),
    ]);
    const cards = cardsOf();
    expect(
      cards.map((card) => [card.getAttribute('data-server'), card.getAttribute('data-steps')]),
    ).toEqual([
      ['browser', '3'],
      ['browser-seaview', '2'],
    ]);
    const [personal, client] = cards;
    expect(
      personal.compareDocumentPosition(client) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText('then the other profile').compareDocumentPosition(personal)).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
    expect(screen.getByText('then the other profile').compareDocumentPosition(client)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('draws one card for a profile used across phases, outside every fold', () => {
    renderParts([
      browser('a'),
      browser('b'),
      phase(0, 2, 'Opened the page'),
      browser('c'),
      browser('d'),
      phase(3, 5, 'Read the page'),
    ]);
    const cards = cardsOf();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute('data-steps', '4');
    for (const panel of screen.getAllByTestId('activity-phase-panel')) {
      expect(within(panel).queryByTestId('browser-card')).toBeNull();
    }
    for (const toggle of screen.getAllByRole('button', { name: /Opened the page|Read the page/ })) {
      fireEvent.click(toggle);
    }
    expect(cardsOf()).toHaveLength(1);
    for (const panel of screen.getAllByTestId('activity-phase-panel')) {
      expect(within(panel).queryByTestId('browser-card')).toBeNull();
    }
  });

  it('draws the card of a lone call inside a phase under that phase, outside its fold', () => {
    renderParts([browser('a'), phase(0, 1, 'Opened the page'), text('done')]);
    const cards = cardsOf();
    expect(cards).toHaveLength(1);
    expect(
      within(screen.getByTestId('activity-phase-panel')).queryByTestId('browser-card'),
    ).toBeNull();
    expect(screen.getByTestId('activity-phase-card').parentElement).toBe(cards[0].parentElement);
  });

  it('updates the one card when a later call is appended', () => {
    const { rerender } = renderParts([browser('a')], { isSubmitting: true });
    expect(cardsOf()[0]).toHaveAttribute('data-steps', '1');
    expect(cardsOf()[0]).toHaveAttribute('data-streaming', 'true');
    rerender(
      <Providers>
        <ContentParts
          {...baseProps}
          isSubmitting
          content={[browser('a'), browser('b', ''), browser('c', '')]}
        />
      </Providers>,
    );
    expect(cardsOf()).toHaveLength(1);
    expect(cardsOf()[0]).toHaveAttribute('data-steps', '3');
    rerender(
      <Providers>
        <ContentParts
          {...baseProps}
          isSubmitting={false}
          content={[browser('a'), browser('b'), browser('c')]}
        />
      </Providers>,
    );
    expect(cardsOf()).toHaveLength(1);
    expect(cardsOf()[0]).toHaveAttribute('data-streaming', 'false');
  });

  it('keeps the card when the anchor call moves from a lone call into a group as the turn goes on', () => {
    const { rerender } = renderParts([browser('a')]);
    expect(cardsOf()).toHaveLength(1);
    rerender(
      <Providers>
        <ContentParts {...baseProps} content={[browser('a'), browser('b')]} />
      </Providers>,
    );
    expect(cardsOf()).toHaveLength(1);
    expect(cardsOf()[0]).toHaveAttribute('data-steps', '2');
  });

  it('shows a message that is not the latest as finished: the streaming flag is for the live message only', () => {
    renderParts([browser('a')], { isSubmitting: true, isLatestMessage: false });
    expect(cardsOf()[0]).toHaveAttribute('data-streaming', 'false');
  });

  describe('render cost of a message with no browser call', () => {
    const cards = BrowserSessionCards as unknown as jest.Mock;
    beforeEach(() => cards.mockClear());

    it('never asks for a card from a lone call, a group or a phase, and not on a streamed delta either', () => {
      const content = [
        linear('a'),
        text('between'),
        linear('b'),
        linear('c'),
        phase(2, 4, 'Read the issues'),
      ];
      const { rerender } = renderParts(content, { isSubmitting: true });
      for (let delta = 0; delta < 3; delta += 1) {
        rerender(
          <Providers>
            <ContentParts
              {...baseProps}
              isSubmitting
              content={[...content, text(`streamed ${delta}`)]}
            />
          </Providers>,
        );
      }
      expect(cards).not.toHaveBeenCalled();
      expect(cardsOf()).toHaveLength(0);
    });

    it('asks only from the renderers that hold a browser call', () => {
      renderParts([
        linear('a'),
        text('between'),
        browser('b'),
        text('and'),
        linear('c'),
        linear('d'),
      ]);
      expect(cards).toHaveBeenCalled();
      for (const [props] of cards.mock.calls) {
        expect(props.anchorIds).toEqual(['b']);
      }
      expect(cardsOf()).toHaveLength(1);
    });
  });
});

/**
 * A subagent's panel draws its stored transcript with this renderer (`register.tsx`), once it has fetched the whole call
 * (`panel.spec.tsx`): a reopened chat's cards inside it are these.
 */
it('draws the issue card and the browser card of a stored transcript', () => {
  const issues = JSON.stringify({
    issues: [{ identifier: 'DEM-1', title: 'Say which language wins', status: 'Todo' }],
  });
  render(
    <Providers>
      <ContentParts
        content={[call('l', 'list_issues_mcp_linear-example', issues), browser('b', 'ok')]}
        messageId="child-message"
        conversationId="child-conversation"
        isCreatedByUser={false}
        isLast={true}
        isLatestMessage={false}
        isSubmitting={false}
        showThinking={false}
      />
    </Providers>,
  );
  expect(screen.getByTestId('linear-card')).toHaveTextContent('Say which language wins');
  expect(screen.getByTestId('browser-card')).toHaveAttribute('data-server', 'browser');
});
