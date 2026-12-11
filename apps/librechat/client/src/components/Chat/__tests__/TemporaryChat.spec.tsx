import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { TConversation } from 'librechat-data-provider';
import { TemporaryChat, TemporaryChatBar } from '../TemporaryChat';
import ChatSettingsProvider from '~/routes/ChatSettings';
import store from '~/store';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render: renderProp }: { render: React.ReactNode }) => <>{renderProp}</>,
}));

jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: (_id: string, label: string) => label,
  useShortcutAriaKey: () => undefined,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => (key === 'com_ui_temporary' ? 'Temporary Chat' : key),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: undefined }),
}));

let mockRetentionMode: string | undefined;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { retentionMode: mockRetentionMode } } }),
}));

beforeEach(() => {
  mockRetentionMode = undefined;
});

function renderChat(
  ui: React.ReactElement,
  { isTemporary, conversation }: { isTemporary: boolean; conversation?: Partial<TConversation> },
) {
  return render(
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.isTemporary, isTemporary);
        if (conversation) {
          set(store.conversationByIndex(0), conversation as TConversation);
        }
      }}
    >
      <ChatSettingsProvider>{ui}</ChatSettingsProvider>
    </RecoilRoot>,
  );
}

describe('TemporaryChat', () => {
  it('offers the toggle on a chat that has not started', () => {
    renderChat(<TemporaryChat />, { isTemporary: false });

    const toggle = screen.getByRole('button', { name: 'Temporary Chat' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('marks the toggle pressed while temporary mode is on', () => {
    renderChat(<TemporaryChat />, { isTemporary: true });

    expect(screen.getByRole('button', { name: 'Temporary Chat' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('locks the toggle on when the administrator enforces temporary chats', () => {
    mockRetentionMode = 'ephemeral';
    renderChat(<TemporaryChat />, { isTemporary: false });

    const toggle = screen.getByRole('button', { name: 'com_ui_temporary_enforced' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).not.toHaveAttribute('aria-keyshortcuts');
  });

  it('keeps the toggle on after a click under enforced temporary chats', async () => {
    mockRetentionMode = 'ephemeral';
    renderChat(<TemporaryChat />, { isTemporary: false });

    const toggle = screen.getByRole('button', { name: 'com_ui_temporary_enforced' });
    await userEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('retires the toggle once the conversation has started', () => {
    renderChat(<TemporaryChat />, {
      isTemporary: true,
      conversation: { conversationId: 'convo-1' },
    });

    expect(screen.queryByRole('button', { name: 'Temporary Chat' })).not.toBeInTheDocument();
  });
});

describe('TemporaryChatBar', () => {
  /** The mode is stored in the browser, so a toggle in one case must not decide the next. */
  beforeEach(() => localStorage.clear());

  it('is not drawn while the chat is not temporary', () => {
    renderChat(<TemporaryChatBar />, { isTemporary: false });

    expect(screen.queryByTestId('temporary-chat-bar')).not.toBeInTheDocument();
  });

  it('says the chat does not enter the memory, as a status for assistive tech', () => {
    renderChat(<TemporaryChatBar />, { isTemporary: true });

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_temporary_bar');
  });

  it('turns temporary mode off from the bar while the chat has not started, and the bar goes', () => {
    renderChat(
      <>
        <TemporaryChat />
        <TemporaryChatBar />
      </>,
      { isTemporary: true },
    );

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_temporary_turn_off' }));

    expect(screen.queryByTestId('temporary-chat-bar')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Temporary Chat' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('the header toggle turns the bar on and off', () => {
    renderChat(
      <>
        <TemporaryChat />
        <TemporaryChatBar />
      </>,
      { isTemporary: false },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Temporary Chat' }));
    expect(screen.getByTestId('temporary-chat-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Temporary Chat' }));
    expect(screen.queryByTestId('temporary-chat-bar')).not.toBeInTheDocument();
  });

  it('stays as a read-only cue on a started temporary conversation, with no way to turn it off', () => {
    renderChat(<TemporaryChatBar />, {
      isTemporary: true,
      conversation: { conversationId: 'convo-1' },
    });

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_temporary_bar');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('stays hidden on a started conversation that is not temporary', () => {
    renderChat(<TemporaryChatBar />, {
      isTemporary: false,
      conversation: { conversationId: 'convo-1' },
    });

    expect(screen.queryByTestId('temporary-chat-bar')).not.toBeInTheDocument();
  });
});
