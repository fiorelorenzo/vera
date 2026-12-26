/**
 * No pause may be left with no way to answer: every shape a paused tool call can have is drawn by one of the two cards, the
 * question above the composer or the message card, and takes a yes and a no, whatever decisions the pause accepts.
 */
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import ApprovalProvider, {
  ResumeSubmitContext,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import MessageSends from '~/components/Chat/Messages/Send/MessageSends';
import type { SendCall } from '~/components/Chat/Messages/Send/model';
import AskDock, { SETTLE_MS } from '../AskDock';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/MCP/useMCPConnectors', () => ({
  useMCPConnectors: () => new Map(),
  resolveConnector: (_connectors: unknown, server: string) => ({
    name: server,
    title: server,
    logo: null,
  }),
}));
jest.mock('~/components/Logo/logo', () => ({ useLogo: () => null }));
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => ({
  __esModule: true,
  ...jest.requireActual('~/components/Chat/Messages/Content/ApprovalContext'),
  useChatApprovalHost: () => ({ readFields: () => ({ conversationId: 'new' }) }),
}));
const mockMutate = jest.fn();
jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: mockMutate }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

/** The message card reads the chat it is in from context: with none, it is the new chat's. */
const CONVERSATION = 'new';

type Decisions = Agents.ToolApprovalDecisionType[];

interface Shape {
  requests: Array<Partial<Agents.ToolApprovalRequest> & { name: string }>;
  allowed?: Decisions;
  config?: Partial<Agents.ToolReviewConfig>;
  payload?: Partial<Agents.ToolApprovalInterruptPayload>;
}

const SHAPES: Array<[string, Shape]> = [
  ['a deletion', { requests: [{ name: 'delete_label_mcp_linear' }] }],
  [
    'two deletions in one step',
    { requests: [{ name: 'delete_a_mcp_x' }, { name: 'delete_b_mcp_x' }] },
  ],
  [
    'a call of a helper',
    {
      requests: [{ name: 'delete_file_mcp_workspace' }],
      payload: { subagent: { agent_id: 'helper' } } as Shape['payload'],
    },
  ],
  [
    'a call that takes only an edit or a no',
    { requests: [{ name: 'update_page_mcp_pages' }], allowed: ['edit', 'reject'] },
  ],
  [
    'a call that takes only an answer of its own',
    { requests: [{ name: 'file_cards_mcp_code' }], allowed: ['respond'] },
  ],
  [
    'a call that offers "do not ask again"',
    {
      requests: [{ name: 'create_event_mcp_calendar' }],
      config: { allow_always: true, remember_scope: 'chat' },
    },
  ],
  [
    'a write to the group memory',
    { requests: [{ name: 'retain_mcp_hindsight', description: 'shared with everyone' }] },
  ],
  ['a browser action', { requests: [{ name: 'browser_click_mcp_browser' }] }],
  ['a tool nobody describes', { requests: [{ name: 'frobnicate' }] }],
];

const pause = (actionId: string, shape: Shape): Agents.PendingAction => ({
  actionId,
  streamId: 'stream-1',
  conversationId: CONVERSATION,
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: shape.requests.map((request, at) => ({
      tool_call_id: `${actionId}-${at}`,
      arguments: { id: 'a1' },
      ...request,
    })),
    review_configs: shape.requests.map((request, at) => ({
      action_name: request.name,
      tool_call_id: `${actionId}-${at}`,
      allowed_decisions: shape.allowed ?? ['approve', 'reject', 'edit', 'respond'],
      ...shape.config,
    })),
    ...shape.payload,
  },
});

const send = jest.fn();

const mount = (store = createStore()) => ({
  store,
  ...render(
    <RecoilRoot>
      <JotaiProvider store={store}>
        <ApprovalProvider>
          <ResumeSubmitContext.Provider
            value={{ submitToolApproval: send, submitAskAnswer: async () => {} }}
          >
            <AskDock conversationId={CONVERSATION} />
          </ResumeSubmitContext.Provider>
        </ApprovalProvider>
      </JotaiProvider>
    </RecoilRoot>,
  ),
});

const press = (testId: 'yes-card-yes' | 'yes-card-no', times: number) => {
  for (let at = 0; at < times; at++) {
    const button = screen.getByTestId(testId);
    expect(button).toBeEnabled();
    act(() => jest.advanceTimersByTime(SETTLE_MS));
    fireEvent.click(button);
  }
};

/** What the server accepts of each call, checked as the resume route does: a decision the pause did not offer is refused. */
const expectAccepted = (shape: Shape, decisions: Agents.ToolApprovalResolution[]) => {
  expect(decisions).toHaveLength(shape.requests.length);
  for (const { decision } of decisions) {
    expect(shape.allowed ?? ['approve', 'reject', 'edit', 'respond']).toContain(decision);
  }
};

beforeEach(() => {
  jest.useFakeTimers();
  send.mockReset();
  mockMutate.mockReset();
});

describe.each(SHAPES)('a pause with %s', (_label, shape) => {
  it.each(['yes-card-yes', 'yes-card-no'] as const)('is answered with %s', (button) => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), pause('action-1', shape));
    mount(store);
    const noAccepted = shape.allowed?.some((decision) => decision !== 'edit') ?? true;
    if (button === 'yes-card-no' && !noAccepted) {
      return;
    }
    press(button, shape.requests.length);
    expect(send).toHaveBeenCalledTimes(1);
    expectAccepted(shape, send.mock.calls[0][1]);
  });
});

describe('a second press at once', () => {
  it('answers nothing of the question that just took the place of the answered one', () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), pause('action-1', SHAPES[1][1]));
    mount(store);
    fireEvent.click(screen.getByTestId('yes-card-yes'));
    fireEvent.click(screen.getByTestId('yes-card-yes'));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId('yes-card-position')).toBeInTheDocument();
  });
});

describe('pauses over time', () => {
  const [, deletion] = SHAPES[0];

  it('draws the second pause after the first is answered', () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily(CONVERSATION), pause('action-1', deletion));
    const view = mount(store);
    press('yes-card-yes', 1);
    view.unmount();
    store.set(pendingApprovalActionFamily(CONVERSATION), pause('action-2', deletion));
    mount(store);
    press('yes-card-no', 1);
    expect(send).toHaveBeenLastCalledWith('action-2', [
      { tool_call_id: 'action-2-0', decision: 'reject' },
    ]);
  });

  it('draws the question again after a reload, with nothing kept from before it', () => {
    const action = pause('action-1', SHAPES[1][1]);
    const before = createStore();
    before.set(pendingApprovalActionFamily(CONVERSATION), action);
    mount(before);
    press('yes-card-yes', 1);
    cleanup();

    const after = createStore();
    after.set(pendingApprovalActionFamily(CONVERSATION), action);
    mount(after);
    press('yes-card-yes', 2);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

const note = {
  channel: 'pigeon',
  label: 'Pigeon post',
  fields: { to: ['loft'], text: 'note' },
  editable: ['note'],
};
const message = (id: string): SendCall => ({
  id,
  name: 'release_mcp_pigeon',
  args: { loft: 'loft-7', note: id },
  message: note,
});
const request = ({ id, name, args, message: described }: SendCall) => ({
  name,
  tool_call_id: id,
  arguments: args,
  message: described,
});
const messagePause = (
  calls: SendCall[],
  others: Array<{ name: string; tool_call_id: string; arguments: object }> = [],
): Agents.PendingAction => {
  const requests = [...calls.map(request), ...others];
  return {
    ...pause('action-m', SHAPES[0][1]),
    actionId: 'action-m',
    payload: {
      type: 'tool_approval',
      action_requests: requests as Agents.ToolApprovalRequest[],
      review_configs: requests.map((each) => ({
        action_name: each.name,
        tool_call_id: each.tool_call_id,
        allowed_decisions: ['approve', 'reject', 'edit'],
      })),
    },
  };
};

/** Both cards over one pause, as the chat mounts them. */
const mountBoth = (action: Agents.PendingAction, calls: SendCall[]) => {
  const store = createStore();
  store.set(pendingApprovalActionFamily(CONVERSATION), action);
  render(
    <RecoilRoot>
      <JotaiProvider store={store}>
        <ApprovalProvider>
          <ResumeSubmitContext.Provider
            value={{ submitToolApproval: send, submitAskAnswer: async () => {} }}
          >
            <MessageSends calls={calls} messageId="reply-1" live />
            <AskDock conversationId={CONVERSATION} />
          </ResumeSubmitContext.Provider>
        </ApprovalProvider>
      </JotaiProvider>
    </RecoilRoot>,
  );
  return store;
};

describe.each([1, 3])('a pause of %s message(s)', (count) => {
  const calls = Array.from({ length: count }, (_, at) => message(`m${at}`));

  it.each([
    ['send-all', 'approve'],
    ['send-discard', 'reject'],
  ])('is answered on the message card with %s', (button, decision) => {
    mountBoth(messagePause(calls), calls);
    expect(screen.queryByTestId('yes-card')).toBeNull();
    fireEvent.click(screen.getByTestId(button));
    expect(mockMutate.mock.calls[0][0].decisions).toEqual(
      calls.map(({ id }) => ({ tool_call_id: id, decision })),
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('a message and another question', () => {
  const deletion = { name: 'delete_label_mcp_linear', tool_call_id: 'd', arguments: { id: 'a1' } };

  /* The head gives the messages of a step a pause of their own; one that held both would still be answerable, on one card. */
  it.each(['yes-card-yes', 'yes-card-no'] as const)(
    'in one pause are both answered above the composer with %s, and the message card offers no press',
    (button) => {
      mountBoth(messagePause([message('m0')], [deletion]), [message('m0')]);
      expect(screen.getByTestId('send-all')).toBeDisabled();
      press(button, 2);
      expect(
        send.mock.calls[0][1].map((each: { tool_call_id: string }) => each.tool_call_id),
      ).toEqual(['m0', 'd']);
    },
  );

  it('in two pauses are answered one card after the other', () => {
    const calls = [message('m0')];
    const store = mountBoth(messagePause(calls), calls);
    fireEvent.click(screen.getByTestId('send-all'));
    act(() =>
      store.set(pendingApprovalActionFamily(CONVERSATION), pause('action-2', SHAPES[0][1])),
    );
    press('yes-card-yes', 1);
    expect(send).toHaveBeenLastCalledWith('action-2', [
      { tool_call_id: 'action-2-0', decision: 'approve' },
    ]);
  });
});
