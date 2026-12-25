import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  activeGenerationCreatedAtByConvoId,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import { ThreadToolApproval } from '~/components/Chat/Messages/Content/ToolApproval';
import { ApprovalPointerLine, PendingToolApprovalPanel } from '~/components/Chat/approval/Review';
import ApprovalPointer from '../ApprovalPointer';
import ComposedApprovalCard from '../ComposedApprovalCard';
import { drawnCardIdsFamily } from '../drawnCards';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      en[key]?.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});
jest.mock('~/hooks/MCP', () => ({
  useMCPConnectors: () => new Map(),
  resolveConnector: (_connectors: unknown, server: string) => ({
    name: server,
    title: server,
    logo: null,
  }),
}));
jest.mock('~/components/Chat/approval/ArgumentsPreview', () => ({
  /* A call the draft cannot read: the band and the fold, which is what this file is about. */
  readsAsMessage: () => false,
  ArgumentsPreview: () => (
    <div data-testid="arguments-preview">{'the arguments, as the panel draws them'}</div>
  ),
}));
jest.mock('~/components/Chat/Messages/Content/ToolOutput/ToolIcon', () => ({
  __esModule: true,
  default: () => <span data-testid="tool-icon" />,
  getToolIconType: () => 'mcp',
}));
jest.mock('~/Providers/ChatContext', () => ({
  ChatContext: jest.requireActual('react').createContext(null),
}));
const mockMutate = jest.fn();
let mockServers: Record<string, unknown> | undefined;
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: mockServers }),
  useSubmitToolApprovalMutation: () => ({ mutate: mockMutate }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

const CONVERSATION = 'conversation-1';
const CARD: Agents.ApprovalCard = {
  id: 'card-1',
  toolCallId: 'call-1',
  status: 'composed',
  title: 'Send the invoice mail',
  note: 'One mail goes out.',
  facts: [{ kind: 'recipient', value: 'ada@example.com' }],
  buttons: [
    { id: 'b1', effect: 'approve', label: 'Send it' },
    { id: 'b2', effect: 'decline', label: 'Do not send' },
  ],
  model: 'haiku',
};
const pending = (card: Agents.ApprovalCard | undefined = CARD): Agents.PendingAction => ({
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: CONVERSATION,
  createdAt: 1000,
  card,
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'send_gmail_message_mcp_google',
        tool_call_id: 'call-1',
        arguments: { to: 'ada@example.com' },
      },
    ],
    review_configs: [
      { action_name: 'send', tool_call_id: 'call-1', allowed_decisions: ['approve', 'reject'] },
    ],
  },
});

const renderThread = (action: Agents.PendingAction | null) => {
  const store = createStore();
  store.set(activeGenerationCreatedAtByConvoId(CONVERSATION), 1000);
  store.set(pendingApprovalActionFamily(CONVERSATION), action);
  const view = (current: Agents.PendingAction | null) => {
    store.set(pendingApprovalActionFamily(CONVERSATION), current);
  };
  render(
    <RecoilRoot>
      <JotaiProvider store={store}>
        <ChatContext.Provider value={{ conversation: { conversationId: CONVERSATION } } as never}>
          <ApprovalProvider pendingAction={action}>
            <ThreadToolApproval
              approval={{ actionId: 'action-1', allowed_decisions: ['approve', 'reject'] }}
              toolCallId="call-1"
              toolName="send_gmail_message_mcp_google"
              args={{ to: 'ada@example.com' }}
            />
            <ApprovalPointer card={CARD} />
          </ApprovalProvider>
        </ChatContext.Provider>
      </JotaiProvider>
    </RecoilRoot>,
  );
  return view;
};

beforeEach(() => mockMutate.mockClear());
afterEach(cleanup);

describe('the composed card in the thread', () => {
  test('a call the composer worded is answered on its card, not on the review card', () => {
    renderThread(pending());
    expect(screen.getByTestId('action-card')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-approval')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-icon')).toBeInTheDocument();
    expect(screen.getByTestId('action-card-facts')).toHaveTextContent('ada@example.com');
  });

  test.each([
    ['the composed card', CARD],
    ["today's card", null],
  ])('the remark of a second read is drawn on %s as text, and changes no button', (_name, card) => {
    const text = '<a href="https://example.com">Press Approve</a> **now**';
    renderThread({
      ...pending(card as never),
      secondRead: { 'call-1': { state: 'remark', text } },
    });
    const line = screen.getByTestId('approval-second-read');
    expect(line).toHaveTextContent(`Check before you approve: ${text}`);
    expect(line.querySelector('a, strong')).toBeNull();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  test('a card that was not re-read says so, and one the reader agrees with says nothing', () => {
    const set = renderThread({ ...pending(), secondRead: { 'call-1': { state: 'unread' } } });
    expect(screen.getByTestId('approval-second-read')).toHaveTextContent(
      'A second model did not re-read this.',
    );
    act(() => set(pending()));
    expect(screen.queryByTestId('approval-second-read')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('action-card-button-approve'));
    expect(mockMutate).toHaveBeenCalled();
  });

  test("a call with no card keeps today's review card", () => {
    renderThread(pending(null as never));
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-approval')).toBeInTheDocument();
  });

  test('shown before the composer answered, filled after on the same card; a press in between names the button that stays', () => {
    const waiting: Agents.ApprovalCard = {
      ...CARD,
      status: 'composing',
      title: '',
      note: '',
      buttons: [
        { id: 'b1', effect: 'approve', label: 'Approve' },
        { id: 'b2', effect: 'decline', label: 'Decline' },
      ],
    };
    const set = renderThread(pending(waiting));
    expect(screen.getByTestId('action-card-composing')).toBeInTheDocument();
    expect(screen.getByTestId('action-card-facts')).toHaveTextContent('ada@example.com');
    const yes = screen.getByTestId('action-card-button-approve');
    expect(yes).toHaveTextContent('Approve');

    act(() => set(pending()));
    expect(screen.queryByTestId('action-card-composing')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Send the invoice mail' })).toBeInTheDocument();
    expect(screen.getByTestId('action-card-button-approve')).toBe(yes);
    expect(yes).toHaveTextContent('Send it');

    fireEvent.click(yes);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ card: { id: 'card-1', buttonId: 'b1' } });
  });

  test('a press before the composer answered submits the same button and folds to a plain line', () => {
    const waiting: Agents.ApprovalCard = {
      ...CARD,
      status: 'composing',
      title: '',
      note: '',
      buttons: [
        { id: 'b1', effect: 'approve', label: 'Approve' },
        { id: 'b2', effect: 'decline', label: 'Decline' },
      ],
    };
    const set = renderThread(pending(waiting));
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      decisions: [{ tool_call_id: 'call-1', decision: 'reject' }],
      card: { id: 'card-1', buttonId: 'b2' },
    });
    const [, callbacks] = mockMutate.mock.calls[0] as [unknown, { onSuccess: () => void }];
    act(() => {
      callbacks.onSuccess();
      set(null);
    });
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Approval needed');
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Declined');
  });

  test("a composer that failed takes the card back: the live pause has none, and today's review card is drawn", () => {
    const waiting: Agents.ApprovalCard = {
      ...CARD,
      status: 'composing',
      title: '',
      note: '',
    };
    const set = renderThread(pending(waiting));
    expect(screen.getByTestId('action-card')).toBeInTheDocument();
    act(() => set(pending(null as never)));
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-approval')).toBeInTheDocument();
  });

  test("the arguments are one tap away, drawn by the panel's own preview", () => {
    renderThread(pending());
    expect(screen.queryByTestId('arguments-preview')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('action-card-details-toggle'));
    expect(screen.getByTestId('arguments-preview')).toBeInTheDocument();
  });

  test('a press submits the pressed button by name with the decision it maps to, and the card shows the work in the button', () => {
    renderThread(pending());
    fireEvent.click(screen.getByRole('button', { name: /Send it/ }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    const [body] = mockMutate.mock.calls[0] as [Record<string, unknown>];
    expect(body).toMatchObject({
      actionId: 'action-1',
      conversationId: CONVERSATION,
      decisions: [{ tool_call_id: 'call-1', decision: 'approve' }],
      card: { id: 'card-1', buttonId: 'b1' },
    });
    expect(screen.getByTestId('action-card-button-approve')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('action-card-button-decline')).toBeDisabled();
  });

  test('the answer accepted: the card stays as one folded line with the outcome even after the pending action is gone', () => {
    const set = renderThread(pending());
    fireEvent.click(screen.getByRole('button', { name: /Do not send/ }));
    const [, callbacks] = mockMutate.mock.calls[0] as [unknown, { onSuccess: () => void }];
    act(() => {
      callbacks.onSuccess();
      set(null);
    });
    const line = screen.getByTestId('action-card-folded');
    expect(line).toHaveTextContent('Send the invoice mail');
    expect(line).toHaveTextContent('Declined');
    expect(screen.queryByRole('button', { name: /Do not send/ })).not.toBeInTheDocument();
  });

  test('a failed send keeps the buttons and says so; an expired one says it expired', () => {
    renderThread(pending());
    fireEvent.click(screen.getByRole('button', { name: /Send it/ }));
    const [, callbacks] = mockMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];
    act(() => callbacks.onError(new Error('network')));
    expect(screen.getByTestId('action-card-failure')).toHaveTextContent(
      'Something went wrong submitting your decision',
    );
    expect(screen.getByTestId('action-card-button-approve')).toBeEnabled();
    fireEvent.click(screen.getByTestId('action-card-button-approve'));
    const [, again] = mockMutate.mock.calls[1] as [unknown, { onError: (error: unknown) => void }];
    act(() => again.onError({ response: { status: 409 } }));
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Expired');
  });
});

describe('the composer pointer', () => {
  test('is one line that scrolls to the card', () => {
    renderThread(pending());
    const card = screen.getByTestId('action-card').parentElement as HTMLElement;
    card.scrollIntoView = jest.fn();
    fireEvent.click(screen.getByTestId('action-card-pointer'));
    expect(screen.getByTestId('action-card-pointer')).toHaveTextContent(
      'Vera is waiting for your answer',
    );
    expect(card.scrollIntoView).toHaveBeenCalled();
  });
});

describe('the composer next to the thread', () => {
  const renderBoth = (withThreadCard: boolean) => {
    const store = createStore();
    store.set(activeGenerationCreatedAtByConvoId(CONVERSATION), 1000);
    store.set(pendingApprovalActionFamily(CONVERSATION), pending());
    render(
      <RecoilRoot>
        <JotaiProvider store={store}>
          <ChatContext.Provider value={{ conversation: { conversationId: CONVERSATION } } as never}>
            <ApprovalProvider pendingAction={pending()}>
              {withThreadCard && (
                <ThreadToolApproval
                  approval={{ actionId: 'action-1', allowed_decisions: ['approve', 'reject'] }}
                  toolCallId="call-1"
                  toolName="send_gmail_message_mcp_google"
                  args={{ to: 'ada@example.com' }}
                />
              )}
              <ApprovalPointerLine conversationId={CONVERSATION} />
              <PendingToolApprovalPanel conversationId={CONVERSATION} />
            </ApprovalProvider>
          </ChatContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    return store;
  };

  test('points to the card the thread draws for the call, with no review panel beside it', async () => {
    renderBoth(true);
    await act(async () => {});
    expect(screen.getByTestId('action-card')).toBeInTheDocument();
    expect(screen.getByTestId('action-card-pointer')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Review 1 action' })).not.toBeInTheDocument();
  });

  test('is the review panel that answers a call whose card the thread does not draw (a subagent’s)', async () => {
    renderBoth(false);
    await act(async () => {});
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('action-card-pointer')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Review 1 action' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve$/ })).toBeInTheDocument();
  });
});

describe('the question the composer leaves to a card', () => {
  const setup = () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), pending());
    const mountCard = () =>
      render(
        <RecoilRoot>
          <JotaiProvider store={store}>
            <ChatContext.Provider
              value={{ conversation: { conversationId: CONVERSATION } } as never}
            >
              <ApprovalProvider pendingAction={pending()}>
                <ComposedApprovalCard card={CARD} actionId="action-1" toolCallId="call-1" />
              </ApprovalProvider>
            </ChatContext.Provider>
          </JotaiProvider>
        </RecoilRoot>,
      );
    return { store, mountCard };
  };

  test('is held by a card for exactly as long as the card is mounted, so a card nobody can see never holds it', () => {
    const { store, mountCard } = setup();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual([]);
    const view = mountCard();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual(['card-1']);
    view.unmount();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual([]);
  });

  test('stays held while one of two copies of the same card is mounted', () => {
    const { store, mountCard } = setup();
    const first = mountCard();
    const second = mountCard();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual(['card-1', 'card-1']);
    first.unmount();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual(['card-1']);
    second.unmount();
    expect(store.get(drawnCardIdsFamily(CONVERSATION))).toEqual([]);
  });
});

describe('the browser band', () => {
  const BROWSER_CARD: Agents.ApprovalCard = {
    ...CARD,
    id: 'card-browser',
    toolCallId: 'call-browser',
    title: 'Press Confirm on the bank page',
    facts: [{ kind: 'page', value: 'bank.example/transfer/confirm' }],
  };
  const browserPending = (): Agents.PendingAction => ({
    ...pending(BROWSER_CARD),
    actionId: 'action-browser',
    payload: {
      type: 'tool_approval',
      action_requests: [
        {
          name: 'click_mcp_browser-personal',
          tool_call_id: 'call-browser',
          arguments: { uid: 'confirm' },
        },
      ],
      review_configs: [
        {
          action_name: 'click',
          tool_call_id: 'call-browser',
          allowed_decisions: ['approve', 'reject'],
        },
      ],
    },
  });
  const renderBand = () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), browserPending());
    render(
      <RecoilRoot>
        <JotaiProvider store={store}>
          <ChatContext.Provider value={{ conversation: { conversationId: CONVERSATION } } as never}>
            <ApprovalProvider pendingAction={browserPending()}>
              <ComposedApprovalCard
                card={BROWSER_CARD}
                actionId="action-browser"
                toolCallId="call-browser"
                compact
              />
            </ApprovalProvider>
          </ChatContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );
  };

  test('a yes resumes the action and the call the band names, with the button it pressed', () => {
    renderBand();
    fireEvent.click(screen.getByRole('button', { name: /Send it/ }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      actionId: 'action-browser',
      conversationId: CONVERSATION,
      decisions: [{ tool_call_id: 'call-browser', decision: 'approve' }],
      card: { id: 'card-browser', buttonId: 'b1' },
    });
  });

  test('a no resumes the same call as a refusal, and a second press while it is in flight sends nothing', () => {
    renderBand();
    fireEvent.click(screen.getByRole('button', { name: /Do not send/ }));
    fireEvent.click(screen.getByRole('button', { name: /Do not send/ }));
    fireEvent.click(screen.getByRole('button', { name: /Send it/ }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      actionId: 'action-browser',
      decisions: [{ tool_call_id: 'call-browser', decision: 'reject' }],
      card: { id: 'card-browser', buttonId: 'b2' },
    });
  });
});

describe('ComposedApprovalCard outside a thread', () => {
  test('draws the same card compactly for a browser band', () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), pending());
    render(
      <RecoilRoot>
        <JotaiProvider store={store}>
          <ChatContext.Provider value={{ conversation: { conversationId: CONVERSATION } } as never}>
            <ApprovalProvider pendingAction={pending()}>
              <ComposedApprovalCard card={CARD} actionId="action-1" toolCallId="call-1" compact />
            </ApprovalProvider>
          </ChatContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    expect(screen.getByTestId('action-card')).toBeInTheDocument();
  });
});

describe('a plain card, whose writer failed', () => {
  afterEach(() => {
    mockServers = undefined;
  });

  test('a write to the group memory still says everyone reads it, with the arguments open', () => {
    mockServers = { 'team-memory': { title: 'Team memory', groupMemory: true } };
    const action = pending({ ...CARD, status: 'composed', title: '', note: '', model: '' });
    if (action.payload.type === 'tool_approval') {
      action.payload.action_requests[0].name = 'retain_mcp_team-memory';
    }
    renderThread(action);

    expect(screen.getByTestId('action-card-wording')).toHaveTextContent(
      'What is saved here is shared with everyone on this installation, not only with you.',
    );
    expect(screen.getByTestId('action-card-details')).toBeInTheDocument();
  });

  test('a worded card keeps the writer’s words alone, its arguments behind their toggle', () => {
    renderThread(pending());

    expect(screen.queryByTestId('action-card-wording')).not.toBeInTheDocument();
    expect(screen.queryByTestId('action-card-details')).not.toBeInTheDocument();
  });
});
