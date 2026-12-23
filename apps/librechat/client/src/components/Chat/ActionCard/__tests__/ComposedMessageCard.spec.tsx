/**
 * TENANT-ONLY. A gated message on the composed card: the draft is what the card shows, with the real preview parsers, for each
 * channel; an edited body is what gets sent; a call the draft cannot read keeps the facts band.
 */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  activeGenerationCreatedAtByConvoId,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import ComposedApprovalCard from '../ComposedApprovalCard';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) => {
      const form = values?.count === 1 ? 'one' : 'other';
      const text = (values?.count != null ? en[`${key}_${form}`] : undefined) ?? en[key] ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? values?.[Number(name)] ?? ''),
      );
    },
  };
});
jest.mock('~/hooks/MCP', () => ({
  useMCPConnectors: () => new Map(),
  resolveConnector: () => undefined,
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
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: undefined }),
  useSubmitToolApprovalMutation: () => ({ mutate: mockMutate }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));
jest.mock('~/store/agents', () => ({
  useGetEphemeralAgent: () => () => undefined,
}));

const CONVERSATION = 'conversation-1';
const CARD: Agents.ApprovalCard = {
  id: 'card-1',
  toolCallId: 'call-1',
  status: 'composed',
  title: 'Send the message',
  note: 'One message goes out.',
  facts: [{ kind: 'field', name: 'message', value: 'See you at nine.' }],
  buttons: [
    { id: 'b1', effect: 'approve', label: 'Send it' },
    { id: 'b2', effect: 'decline', label: 'Do not send' },
  ],
  model: 'haiku',
};

function renderCard(name: string, args: Record<string, unknown>, card = CARD) {
  const action: Agents.PendingAction = {
    actionId: 'action-1',
    streamId: 'stream-1',
    conversationId: CONVERSATION,
    createdAt: 1000,
    card,
    payload: {
      type: 'tool_approval',
      action_requests: [{ name, tool_call_id: 'call-1', arguments: args }],
      review_configs: [
        {
          action_name: name,
          tool_call_id: 'call-1',
          allowed_decisions: ['approve', 'reject', 'edit'],
        },
      ],
    },
  };
  const store = createStore();
  store.set(activeGenerationCreatedAtByConvoId(CONVERSATION), 1000);
  store.set(pendingApprovalActionFamily(CONVERSATION), action);
  render(
    <RecoilRoot>
      <JotaiProvider store={store}>
        <ChatContext.Provider value={{ conversation: { conversationId: CONVERSATION } } as never}>
          <ApprovalProvider pendingAction={action}>
            <ComposedApprovalCard card={card} actionId="action-1" toolCallId="call-1" />
          </ApprovalProvider>
        </ChatContext.Provider>
      </JotaiProvider>
    </RecoilRoot>,
  );
}

const submitted = () => mockMutate.mock.calls[0][0];

beforeEach(() => mockMutate.mockClear());
afterEach(cleanup);

describe('a gated message on the composed card', () => {
  test.each([
    [
      'Gmail',
      'send_gmail_message_mcp_google',
      { to: 'ada@example.com', subject: 'Nine', body: 'See you at nine.' },
      'body',
    ],
    [
      'WhatsApp',
      'MessageSendText_mcp_whatsapp',
      { chatId: '15550100@c.us', text: 'See you at nine.' },
      'text',
    ],
    [
      'Telegram',
      'send_message_mcp_telegram',
      { chat_id: 42, message: 'See you at nine.' },
      'message',
    ],
    [
      'Slack',
      'send_message_mcp_slack',
      { channel_id: 'C0123', message: 'See you at nine.' },
      'message',
    ],
  ])(
    'shows the %s draft open instead of the band, and sends the body as edited',
    (_channel, name, args, bodyKey) => {
      renderCard(name, args);
      expect(screen.getByTestId('message-body-text')).toHaveTextContent('See you at nine.');
      expect(screen.queryByTestId('action-card-facts')).not.toBeInTheDocument();
      expect(screen.queryByTestId('action-card-details-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('raw-arguments')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Edit: Message' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
        target: { value: 'See you at ten.' },
      });
      fireEvent.click(screen.getByTestId('action-card-button-approve'));

      expect(submitted().decisions).toEqual([
        {
          tool_call_id: 'call-1',
          decision: 'edit',
          editedArguments: { ...args, [bodyKey]: 'See you at ten.' },
        },
      ]);
      /* A card click would have the server read its stored yes, which sends the old words. */
      expect(submitted().card).toBeUndefined();
    },
  );

  test('an untouched draft is answered by the card’s own button, and a no stays a no after an edit', () => {
    renderCard('send_message_mcp_telegram', { chat_id: 42, message: 'See you at nine.' });
    fireEvent.click(screen.getByTestId('action-card-button-approve'));
    expect(submitted().card).toEqual({ id: 'card-1', buttonId: 'b1' });

    cleanup();
    mockMutate.mockClear();
    renderCard('send_message_mcp_telegram', { chat_id: 42, message: 'See you at nine.' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit: Message' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'See you at ten.' },
    });
    fireEvent.click(screen.getByTestId('action-card-button-decline'));
    expect(submitted().card).toEqual({ id: 'card-1', buttonId: 'b2' });
    expect(submitted().decisions).toEqual([{ tool_call_id: 'call-1', decision: 'reject' }]);
  });

  test('a note that quotes the text gives way once the text is edited, and another note stays', () => {
    const args = { chat_id: 42, message: 'See you at nine.' };
    const edit = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit: Message' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
        target: { value: 'See you at ten.' },
      });
    };
    renderCard('send_message_mcp_telegram', args, {
      ...CARD,
      note: 'It says “see you at nine” to the team.',
    });
    expect(screen.getByTestId('action-card-note')).toBeInTheDocument();
    edit();
    expect(screen.queryByTestId('action-card-note')).not.toBeInTheDocument();

    cleanup();
    renderCard('send_message_mcp_telegram', args);
    edit();
    expect(screen.getByTestId('action-card-note')).toHaveTextContent('One message goes out.');
  });

  test('a message the draft cannot read keeps the band, with its arguments behind the fold', () => {
    renderCard('send_message_mcp_telegram', { chat_id: 42, channel_id: 'C1', message: 'Hello' });
    expect(screen.getByTestId('action-card-facts')).toBeInTheDocument();
    expect(screen.getByTestId('action-card-details-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('message-preview')).not.toBeInTheDocument();
  });
});
