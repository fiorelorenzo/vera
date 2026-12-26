/**
 * No pause may be left with no way to answer: every shape a paused tool call can have is drawn by the card above the composer
 * and takes a yes and a no, whatever decisions the pause accepts.
 */
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import ApprovalProvider, {
  ResumeSubmitContext,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import AskDock from '../AskDock';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

const CONVERSATION = 'conversation-1';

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

beforeEach(() => send.mockReset());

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

  it('leaves a pause of messages to the message card', () => {
    const store = createStore();
    store.set(
      pendingApprovalActionFamily(CONVERSATION),
      pause('action-1', {
        requests: [
          {
            name: 'send_message_mcp_openwa',
            message: { channel: 'whatsapp' },
          } as Shape['requests'][number],
        ],
      }),
    );
    mount(store);
    expect(screen.queryByTestId('yes-card')).toBeNull();
  });
});
