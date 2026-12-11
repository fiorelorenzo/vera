import React, { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { RecoilRoot } from 'recoil';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EModelEndpoint, type TConversation, type TMessage } from 'librechat-data-provider';
import {
  MessagesViewContext,
  MessagesOperationsContext,
  MessagesSubmittingContext,
} from '~/Providers/MessagesViewContext';
import type { MessagesOperations, MessagesViewContextValue } from '~/Providers/MessagesViewContext';
import { ChatContext } from '@librechat/chat/react';
import type { ChatContract } from '@librechat/chat/react';
import { HoverButtons } from '@librechat/chat/components';
import '~/Providers/MessagesHostContext';
import EditMessage from '~/components/Chat/Messages/Content/EditMessage';

/** Rendi ricorrente reads the startup config and the role; its own spec covers it. */
jest.mock('~/components/Schedules/RecurringButton', () => ({
  __esModule: true,
  default: () => null,
}));

const conversation = {
  conversationId: 'convo-1',
  endpoint: EModelEndpoint.agents,
  model: 'agent_1',
} as TConversation;

const userMessage = {
  messageId: 'user-1',
  conversationId: 'convo-1',
  parentMessageId: 'root-message',
  isCreatedByUser: true,
  text: 'Summarise the retention rules for Seaview',
} as TMessage;

const answer = {
  messageId: 'assistant-1',
  conversationId: 'convo-1',
  parentMessageId: 'user-1',
  isCreatedByUser: false,
  text: 'Seaview keeps three categories',
} as TMessage;

/**
 * A message row as the thread draws it: the hover action, and the editor once it opens. The abort is
 * faked the way the head settles it: the generation ends after `stopGenerating`, and `ask` refuses
 * while one is still running, as the real one does.
 */
function Row({ ask, stopSettles }: { ask: jest.Mock; stopSettles: boolean }) {
  const [submitting, setSubmitting] = useState(true);
  const [editing, setEditing] = useState(false);
  const thread = [userMessage, answer];
  const stopGenerating = () => {
    if (stopSettles) {
      setSubmitting(false);
    }
  };
  const operations = {
    ask,
    getMessages: () => thread,
    setMessages: jest.fn(),
    stopGenerating,
  } as unknown as MessagesOperations;
  const view = { conversation, conversationId: 'convo-1' } as unknown as MessagesViewContextValue;
  const guardedAsk = (...args: Parameters<typeof ask>) => (submitting ? false : ask(...args));
  return (
    <MessagesViewContext.Provider value={view}>
      <MessagesOperationsContext.Provider value={operations}>
        <MessagesSubmittingContext.Provider value={submitting}>
          <ChatContext.Provider value={{ index: 0, isSubmitting: submitting } as ChatContract}>
            <HoverButtons
              index={0}
              isLast={false}
              isEditing={editing}
              message={userMessage}
              conversation={conversation}
              enterEdit={(cancel) => setEditing(cancel !== true)}
              regenerate={jest.fn()}
              handleContinue={jest.fn()}
              copyToClipboard={jest.fn()}
              getCanCopy={() => true}
              latestMessageId={answer.messageId}
            />
            {editing && (
              <EditMessage
                text={userMessage.text}
                message={userMessage}
                isSubmitting={submitting}
                ask={guardedAsk as never}
                enterEdit={(cancel) => setEditing(cancel !== true)}
                siblingIdx={0}
                setSiblingIdx={jest.fn()}
              />
            )}
          </ChatContext.Provider>
        </MessagesSubmittingContext.Provider>
      </MessagesOperationsContext.Provider>
    </MessagesViewContext.Provider>
  );
}

const renderRow = (props: { stopSettles: boolean }) => {
  const ask = jest.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <MemoryRouter>
          <Row ask={ask} stopSettles={props.stopSettles} />
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return ask;
};

describe('Stop and edit on the last message', () => {
  it('stops the answer, opens the edit in place and resubmits the corrected message', async () => {
    const user = userEvent.setup();
    const ask = renderRow({ stopSettles: true });

    await user.click(screen.getByTestId('stop-and-edit-button'));

    const editor = await screen.findByTestId('message-text-editor');
    await waitFor(() => expect(editor).toBeEnabled());
    await user.clear(editor);
    await user.type(editor, 'Summarise the retention rules for Seaview and Vortex');
    await user.click(screen.getByRole('button', { name: /rerun|submit|update/i }));

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toMatchObject({
      text: 'Summarise the retention rules for Seaview and Vortex',
      parentMessageId: 'root-message',
      conversationId: 'convo-1',
    });
    /** The editor closes once the corrected message was sent. */
    await waitFor(() => expect(screen.queryByTestId('message-text-editor')).toBeNull());
  });

  it('keeps the editor open, nothing sent, while the answer has not stopped yet', async () => {
    const user = userEvent.setup();
    const ask = renderRow({ stopSettles: false });

    await user.click(screen.getByTestId('stop-and-edit-button'));

    const editor = await screen.findByTestId('message-text-editor');
    expect(editor).toBeDisabled();
    act(() => undefined);
    expect(ask).not.toHaveBeenCalled();
  });
});
