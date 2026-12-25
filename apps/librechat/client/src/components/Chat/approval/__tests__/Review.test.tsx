import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  activeGenerationCreatedAtByConvoId,
  browserBandIdsFamily,
  composerOverlayCountFamily,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import {
  ApprovalPointerLine,
  PendingToolApprovalButton,
  PendingToolApprovalPanel,
} from '../Review';
import { drawnCardIdsFamily } from '~/components/Chat/ActionCard/drawnCards';
import { ChatContext } from '~/Providers/ChatContext';

const mockApprovalMutate = jest.fn();

jest.mock('@librechat/client', () => ({
  Button: jest
    .requireActual('react')
    .forwardRef(
      (
        { children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>,
        ref: React.Ref<HTMLButtonElement>,
      ) => (
        <button ref={ref} {...props}>
          {children}
        </button>
      ),
    ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string | number>) => {
    const labels: Record<string, string> = {
      com_ui_review_action: 'Review 1 action',
      com_ui_review_actions: `Review ${values?.[0]} actions`,
      com_ui_review_create_file: `Create ${values?.[0]}`,
      com_ui_review_run_command: 'Run command',
      com_ui_proposed_contents: 'Proposed contents',
      com_ui_proposed_command: 'Proposed command',
      com_ui_decisions_selected: `${values?.[0]} of ${values?.[1]} decisions selected`,
      com_ui_approve: 'Approve',
      com_ui_reject: 'Reject',
      com_ui_continue: 'Continue',
      com_ui_collapse: 'Collapse',
      com_ui_browser_card_composer_waiting: 'Waiting for your yes in the browser',
      com_ui_approval_write_title: `Change in ${values?.[0]}`,
      com_ui_approval_write_text: `This changes something in ${values?.[0]}.`,
      com_ui_approval_group_shared: 'Shared with everyone.',
    };
    return labels[key] ?? key;
  },
}));

let mockServers: Record<string, { title?: string; groupMemory?: boolean }> | undefined;
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: mockServers }),
  useSubmitToolApprovalMutation: () => ({ mutate: mockApprovalMutate }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/store/agents', () => ({
  useGetEphemeralAgent: () => () => undefined,
}));

const getEphemeralAgent = jest.fn(() => ({ mcp: ['server'] }));

const chatContextValue = {
  conversation: {
    conversationId: 'conversation-1',
    endpoint: 'agents',
    agent_id: 'agent-1',
    model: 'model-1',
  },
  getMessages: () => [],
  setMessages: jest.fn(),
} as unknown as React.ContextType<typeof ChatContext>;

const pendingAction: Agents.PendingAction = {
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: 'conversation-1',
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'create_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'src/new.ts', content: 'export const value = 1;' },
      },
      {
        name: 'bash_tool',
        source: 'librechat_code',
        tool_call_id: 'call-2',
        arguments: { command: 'npm test -- new' },
      },
    ],
    review_configs: [
      {
        action_name: 'create_file',
        tool_call_id: 'call-1',
        allowed_decisions: ['approve', 'reject'],
      },
      {
        action_name: 'bash_tool',
        tool_call_id: 'call-2',
        allowed_decisions: ['approve', 'reject'],
      },
    ],
  },
};

describe('app composer review panel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('Continue sends the whole batch with the conversation fields through the app host', async () => {
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
    jotaiStore.set(activeGenerationCreatedAtByConvoId('conversation-1'), 1000);
    render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ChatSettingsContext.Provider value={{ ...defaultChatSettings, getEphemeralAgent }}>
            <ChatContext.Provider value={chatContextValue}>
              <ApprovalProvider pendingAction={pendingAction}>
                <PendingToolApprovalPanel conversationId="conversation-1" />
              </ApprovalProvider>
            </ChatContext.Provider>
          </ChatSettingsContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Review 2 actions' });
    const approvals = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(approvals[0]);
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    fireEvent.click(approvals[1]);
    const submit = screen.getByRole('button', { name: 'Continue' });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    expect(mockApprovalMutate).toHaveBeenCalledTimes(1);
    expect(mockApprovalMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conversation-1',
        generationCreatedAt: 1000,
        endpoint: 'agents',
        agent_id: 'agent-1',
        model: 'model-1',
        ephemeralAgent: { mcp: ['server'] },
        actionId: 'action-1',
        decisions: [
          expect.objectContaining({ tool_call_id: 'call-1', decision: 'approve' }),
          expect.objectContaining({ tool_call_id: 'call-2', decision: 'approve' }),
        ],
      }),
      expect.any(Object),
    );
  });

  test('words a gated MCP write from the server, never by its tool id, and says a group memory is shared', async () => {
    mockServers = { 'team-memory': { title: 'Team memory', groupMemory: true } };
    const action: Agents.PendingAction = {
      ...pendingAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'retain_mcp_team-memory',
            description: '`retain_mcp_team-memory` is a write action this tenant requires',
            tool_call_id: 'call-m',
            arguments: { content: 'x' },
          },
        ],
        review_configs: [
          {
            action_name: 'retain_mcp_team-memory',
            tool_call_id: 'call-m',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    } as Agents.PendingAction;
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), action);
    const { container } = render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={action}>
            <PendingToolApprovalPanel conversationId="conversation-1" />
          </ApprovalProvider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    expect(await screen.findByText('Change in Team memory')).toBeInTheDocument();
    expect(
      screen.getByText(/This changes something in Team memory\. Shared with everyone\./),
    ).toBeInTheDocument();
    expect(container.textContent).not.toContain('retain_mcp_team-memory');
    mockServers = undefined;
  });

  test("an untitled server's email write reads in the person language in the panel, with no tool id", async () => {
    mockServers = { 'gws-personal': {} };
    const action: Agents.PendingAction = {
      ...pendingAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'send_gmail_message_mcp_gws-personal',
            description:
              '`send_gmail_message_mcp_gws-personal` is a write action this tenant requires',
            tool_call_id: 'call-g',
            arguments: { to: 'ada@example.test', subject: 'Hi', body: 'x' },
          },
        ],
        review_configs: [
          {
            action_name: 'send_gmail_message_mcp_gws-personal',
            tool_call_id: 'call-g',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    } as Agents.PendingAction;
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), action);
    const { container } = render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={action}>
            <PendingToolApprovalPanel conversationId="conversation-1" />
          </ApprovalProvider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    expect(await screen.findByText(/This changes something in gws personal\./)).toBeInTheDocument();
    expect(container.textContent).not.toContain('write action');
    mockServers = undefined;
  });

  describe('a call the card composer worded', () => {
    /** One paused call a subagent made: the thread has no part of its own to draw the card under. */
    const nestedCall: Agents.PendingAction = {
      ...pendingAction,
      card: {
        id: 'card-1',
        toolCallId: 'call-n',
        status: 'composed',
        title: 'Read the site',
        note: '',
        facts: [],
        buttons: [
          { id: 'b1', effect: 'approve', label: 'Approve' },
          { id: 'b2', effect: 'decline', label: 'Decline' },
        ],
        model: 'haiku',
      },
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'CallWixSiteAPI_mcp_wix-site',
            tool_call_id: 'call-n',
            arguments: { path: '/sites/query' },
          },
        ],
        review_configs: [
          {
            action_name: 'CallWixSiteAPI_mcp_wix-site',
            tool_call_id: 'call-n',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    } as Agents.PendingAction;

    const rendered = (drawn: string[]) => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), nestedCall);
      jotaiStore.set(drawnCardIdsFamily('conversation-1'), drawn);
      render(
        <RecoilRoot>
          <JotaiProvider store={jotaiStore}>
            <ApprovalProvider pendingAction={nestedCall}>
              <ApprovalPointerLine conversationId="conversation-1" />
              <PendingToolApprovalPanel conversationId="conversation-1" />
              <PendingToolApprovalButton conversationId="conversation-1" />
            </ApprovalProvider>
          </JotaiProvider>
        </RecoilRoot>,
      );
      return jotaiStore;
    };

    test('is answered in the review panel when no card is on screen for it, since a pointer would have nothing to point to', async () => {
      rendered([]);
      expect(await screen.findByRole('region', { name: 'Review 1 action' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
      expect(screen.getByTestId('pending-tool-approval-button')).toBeInTheDocument();
      expect(screen.queryByTestId('action-card-pointer')).not.toBeInTheDocument();
    });

    test('is pointed to, with no panel and no toggle, while its card is on screen', async () => {
      rendered(['card-1']);
      expect(screen.getByTestId('action-card-pointer')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Review 1 action' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('pending-tool-approval-button')).not.toBeInTheDocument();
    });

    test("another card's id holds nothing: only the card of this call does", async () => {
      rendered(['card-of-another-call']);
      expect(await screen.findByRole('region', { name: 'Review 1 action' })).toBeInTheDocument();
      expect(screen.queryByTestId('action-card-pointer')).not.toBeInTheDocument();
    });

    test('goes back to the review panel the moment its card leaves the screen', async () => {
      const jotaiStore = rendered(['card-1']);
      expect(screen.getByTestId('action-card-pointer')).toBeInTheDocument();
      await act(async () => {
        jotaiStore.set(drawnCardIdsFamily('conversation-1'), []);
      });
      expect(await screen.findByRole('region', { name: 'Review 1 action' })).toBeInTheDocument();
      expect(screen.queryByTestId('action-card-pointer')).not.toBeInTheDocument();
    });
  });

  describe('an action a browser card answers', () => {
    const rendered = (ownedIds: string[]) => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
      jotaiStore.set(browserBandIdsFamily('conversation-1'), ownedIds);
      render(
        <RecoilRoot>
          <JotaiProvider store={jotaiStore}>
            <ApprovalProvider pendingAction={pendingAction}>
              <ApprovalPointerLine conversationId="conversation-1" />
              <PendingToolApprovalPanel conversationId="conversation-1" />
              <PendingToolApprovalButton conversationId="conversation-1" />
            </ApprovalProvider>
          </JotaiProvider>
        </RecoilRoot>,
      );
      return jotaiStore;
    };

    test('draws neither the panel nor its button, and reserves no room above the composer', async () => {
      const jotaiStore = rendered(['call-1', 'call-2']);
      await Promise.resolve();
      expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('pending-tool-approval-button')).not.toBeInTheDocument();
      expect(jotaiStore.get(composerOverlayCountFamily('conversation-1'))).toBe(0);
    });

    test('still draws them when a card holds only some of the calls', async () => {
      rendered(['call-1']);
      expect(await screen.findByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
      expect(screen.getByTestId('pending-tool-approval-button')).toBeInTheDocument();
    });

    describe('the notice that stays in the composer', () => {
      let scrollIntoView: jest.Mock;
      beforeEach(() => {
        scrollIntoView = jest.fn();
        Element.prototype.scrollIntoView = scrollIntoView;
      });

      const withBand = (ownedIds: string[], bandOnPage = true) => {
        const jotaiStore = createStore();
        jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
        jotaiStore.set(browserBandIdsFamily('conversation-1'), ownedIds);
        render(
          <RecoilRoot>
            <JotaiProvider store={jotaiStore}>
              <ApprovalProvider pendingAction={pendingAction}>
                {bandOnPage && (
                  <div data-browser-band="call-2">
                    <button type="button" disabled>
                      {'locked'}
                    </button>
                    <button type="button">{'Yes, run it'}</button>
                  </div>
                )}
                <ApprovalPointerLine conversationId="conversation-1" />
                <PendingToolApprovalPanel conversationId="conversation-1" />
                <PendingToolApprovalButton conversationId="conversation-1" />
              </ApprovalProvider>
            </JotaiProvider>
          </RecoilRoot>,
        );
        return jotaiStore;
      };

      test('says a yes is wanted in the browser while a card holds every call, and never scrolls by itself', () => {
        withBand(['call-1', 'call-2']);
        const notice = screen.getByTestId('pending-browser-approval-notice');
        expect(notice).toHaveTextContent('Waiting for your yes in the browser');
        expect(screen.getByRole('button', { name: 'Waiting for your yes in the browser' })).toBe(
          notice,
        );
        expect(scrollIntoView).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(document.body);
      });

      test('takes the person to the first band it can find, at once, and focuses its first usable button', () => {
        withBand(['call-1', 'call-2']);
        fireEvent.click(screen.getByTestId('pending-browser-approval-notice'));
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'instant' });
        expect(scrollIntoView.mock.instances[0]).toBe(
          document.querySelector('[data-browser-band="call-2"]'),
        );
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Yes, run it' }));
      });

      test('does nothing when no band is on the page', () => {
        withBand(['call-1', 'call-2'], false);
        fireEvent.click(screen.getByTestId('pending-browser-approval-notice'));
        expect(scrollIntoView).not.toHaveBeenCalled();
      });

      test('is not there when the default review UI has the action', async () => {
        withBand(['call-1']);
        expect(screen.queryByTestId('pending-browser-approval-notice')).not.toBeInTheDocument();
        expect(screen.getByTestId('pending-tool-approval-button')).toBeInTheDocument();
      });
    });

    test('comes back when the card goes away', async () => {
      const jotaiStore = rendered(['call-1', 'call-2']);
      expect(screen.queryByTestId('pending-tool-approval-button')).not.toBeInTheDocument();
      await act(async () => {
        jotaiStore.set(browserBandIdsFamily('conversation-1'), []);
      });
      expect(await screen.findByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
      expect(screen.getByTestId('pending-tool-approval-button')).toBeInTheDocument();
    });
  });
});

describe('a call with a long string argument', () => {
  beforeEach(() => jest.clearAllMocks());

  test('shows the whole text without edit mode, and Approve sends no changed arguments', async () => {
    const code = Array.from({ length: 280 }, (_, i) => `await wix.items.insert("c${i}", {});`)
      .join('\n')
      .slice(0, 7000);
    const pending: Agents.PendingAction = {
      actionId: 'action-1',
      streamId: 'stream-1',
      conversationId: 'conversation-1',
      createdAt: 1000,
      payload: {
        type: 'tool_approval',
        action_requests: [
          { name: 'ExecuteWixAPI_mcp_wix', tool_call_id: 'call-1', arguments: { code } },
        ],
        review_configs: [
          {
            action_name: 'ExecuteWixAPI_mcp_wix',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'reject', 'edit'],
          },
        ],
      },
    };
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pending);
    jotaiStore.set(activeGenerationCreatedAtByConvoId('conversation-1'), 1000);
    render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ChatSettingsContext.Provider value={{ ...defaultChatSettings, getEphemeralAgent }}>
            <ChatContext.Provider value={chatContextValue}>
              <ApprovalProvider pendingAction={pending}>
                <PendingToolApprovalPanel conversationId="conversation-1" />
              </ApprovalProvider>
            </ChatContext.Provider>
          </ChatSettingsContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );

    expect((await screen.findByTestId('long-argument-code')).textContent).toBe(code);
    expect(screen.queryByTestId('preview-edited')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(mockApprovalMutate).toHaveBeenCalledTimes(1);
    const [body] = mockApprovalMutate.mock.calls[0] as [
      { decisions: Array<Record<string, unknown>> },
    ];
    expect(body.decisions).toEqual([{ tool_call_id: 'call-1', decision: 'approve' }]);
  });
});
