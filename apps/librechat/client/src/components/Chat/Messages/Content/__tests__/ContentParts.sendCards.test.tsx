import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { RecoilRoot } from 'recoil';
import { ContentTypes } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import type { TMessageContentParts } from 'librechat-data-provider';
import ContentParts from '../ContentParts';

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
  SubagentCall: () => <div data-testid="subagent" />,
}));

jest.mock('../MemoryArtifacts', () => ({ __esModule: true, default: () => <div /> }));

/** The card's own drawing is tested beside it; here it only says which calls it holds. */
jest.mock('~/components/Chat/Messages/Send/MessageSends', () => ({
  __esModule: true,
  default: ({ calls }: { calls: Array<{ id: string }> }) => (
    <div data-testid="send-cards" data-calls={calls.map((each) => each.id).join(',')} />
  ),
  LooseSends: () => null,
}));

jest.mock('~/utils', () => {
  const actual = jest.requireActual('~/utils');
  return {
    ...actual,
    cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
    logger: { error: jest.fn() },
  };
});

const message = { channel: 'pigeon', label: 'Pigeon', fields: { to: ['loft'] }, editable: [] };
const part = (id: string, extra: object): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: { id, args: '{}', output: 'ok', progress: 1, ...extra },
  }) as unknown as TMessageContentParts;
const send = (id: string) => part(id, { name: 'release_mcp_pigeon', message });
const read = (id: string) => part(id, { name: 'list_issues_mcp_linear', output: 'ok' });
const text = (value: string): TMessageContentParts =>
  ({ type: ContentTypes.TEXT, text: value }) as unknown as TMessageContentParts;

const queryClient = new QueryClient();

const renderParts = (content: TMessageContentParts[]) =>
  render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <ContentParts
          messageId="msg1"
          isCreatedByUser={false}
          isLast
          isSubmitting={false}
          showThinking={false}
          isLatestMessage
          content={content}
        />
      </RecoilRoot>
    </QueryClientProvider>,
  );

const cards = () =>
  screen.queryAllByTestId('send-cards').map((card) => card.getAttribute('data-calls'));

describe('ContentParts: messages in the thread', () => {
  it('draws messages next to each other as one card, outside any group of steps', () => {
    renderParts([read('r1'), read('r2'), send('a'), send('b'), send('c'), read('r3')]);
    expect(cards()).toEqual(['a,b,c']);
  });

  it('starts a new card after the voice spoke', () => {
    renderParts([send('a'), text('And one more.'), send('b')]);
    expect(cards()).toEqual(['a', 'b']);
  });

  it('draws what a subagent sent under its row, as one card', () => {
    renderParts([
      part('run', { name: 'subagent', subagent_content: [send('a'), read('r'), send('b')] }),
    ]);
    expect(cards()).toEqual(['a,b']);
  });
});
