import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import temporaryStore from '~/store/temporary';
import ConversationStarters from '../ConversationStarters';

const mockSetValue = jest.fn();
const mockAsk = jest.fn();
const mockSubmitMessage = jest.fn();
const mockNavigate = jest.fn();
const mockDrafts = new Map<string, string>();
let mockConfig: Record<string, unknown> = { quickPromptsEnabled: true };
let mockAnswer:
  | {
      prompts: Array<{
        text: string;
        source: string | null;
        origin?: string;
        conversationId?: string;
      }>;
      origin: string;
    }
  | undefined;

jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));

jest.mock('~/utils', () => ({
  getDraft: (id: string) => mockDrafts.get(id) ?? null,
  setDraft: ({ id, value }: { id: string; value: string }) => mockDrafts.set(id, value),
}));

jest.mock('~/Providers', () => ({
  useChatContext: () => ({ ask: mockAsk }),
  useChatFormContext: () => ({ setValue: mockSetValue }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockConfig }),
  useQuickPromptsQuery: (enabled: boolean) => ({ data: enabled ? mockAnswer : undefined }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ isAuthenticated: true }),
  useSubmitMessage: () => ({ submitMessage: mockSubmitMessage }),
  useLocalize: () => (key: string) =>
    ({
      com_ui_quick_prompts_label: 'Suggested messages',
      com_ui_quick_prompts_source_followup: 'Follow-up',
      com_ui_quick_prompts_source_related: 'Related',
      com_ui_quick_prompts_source_waiting: 'Waiting',
    })[key] ?? key,
}));

function renderStarters({ isTemporary = false } = {}) {
  return render(
    <RecoilRoot initializeState={({ set }) => set(temporaryStore.isTemporary, isTemporary)}>
      <textarea id="prompt-textarea" aria-label="composer" />
      <ConversationStarters />
    </RecoilRoot>,
  );
}

describe('quick prompts under the greeting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig = { quickPromptsEnabled: true };
    mockAnswer = {
      origin: 'person',
      prompts: [
        { text: 'Retry the Stripe webhook with the new signing secret', source: 'followup' },
        { text: 'Answer the question the release run waits on', source: 'waiting' },
      ],
    };
  });

  it('puts the words in the composer and focuses it, and sends nothing', () => {
    renderStarters();
    fireEvent.click(screen.getByRole('button', { name: /Retry the Stripe webhook/ }));
    expect(mockSetValue).toHaveBeenCalledWith(
      'text',
      'Retry the Stripe webhook with the new signing secret',
      expect.any(Object),
    );
    expect(screen.getByLabelText('composer')).toHaveFocus();
    expect(mockAsk).not.toHaveBeenCalled();
    expect(mockSubmitMessage).not.toHaveBeenCalled();
  });

  it('names a prompt by its whole text and what it comes from', () => {
    renderStarters();
    expect(
      screen.getByRole('button', { name: 'Answer the question the release run waits on, Waiting' }),
    ).toBeInTheDocument();
  });

  it('draws a fixed prompt of the tenant with no source word', () => {
    mockAnswer = { origin: 'tenant', prompts: [{ text: 'Help me plan the week', source: null }] };
    renderStarters();
    expect(screen.getByRole('button', { name: 'Help me plan the week' })).toBeInTheDocument();
    expect(screen.queryByText('Follow-up')).toBeNull();
  });

  it('draws nothing where the tenant has the feature off, on the temporary chat, or with no set', () => {
    mockConfig = {};
    const off = renderStarters();
    expect(off.container.querySelector('[role="group"]')).toBeNull();
    off.unmount();
    mockConfig = { quickPromptsEnabled: true };
    const temporary = renderStarters({ isTemporary: true });
    expect(temporary.container.querySelector('[role="group"]')).toBeNull();
    temporary.unmount();
    mockAnswer = { origin: 'person', prompts: [] };
    const none = renderStarters();
    expect(none.container.querySelector('[role="group"]')).toBeNull();
  });

  it('opens the conversation a follow-up continues with its words in that composer, keeping a draft already there', () => {
    mockAnswer = {
      origin: 'person',
      prompts: [
        {
          text: 'Attach the PDF to the bank draft',
          source: 'followup',
          origin: 'Bank account mail',
          conversationId: 'c-bank',
        },
      ],
    };
    mockDrafts.clear();
    mockDrafts.set('c-bank', 'Half a thought');
    renderStarters();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Attach the PDF to the bank draft, Follow-up, Bank account mail',
      }),
    );
    expect(mockDrafts.get('c-bank')).toBe('Half a thought\nAttach the PDF to the bank draft');
    expect(mockNavigate).toHaveBeenCalledWith('/c/c-bank');
    expect(mockSetValue).not.toHaveBeenCalled();
    expect(mockSubmitMessage).not.toHaveBeenCalled();
  });

  it('leaves the cursor after the draft once the opened conversation has restored it, not before', () => {
    jest.useFakeTimers();
    try {
      mockAnswer = {
        origin: 'person',
        prompts: [{ text: 'Attach the PDF', source: 'followup', conversationId: 'c-bank' }],
      };
      mockDrafts.clear();
      renderStarters();
      const composer = screen.getByLabelText('composer') as HTMLTextAreaElement;
      fireEvent.click(screen.getByRole('button', { name: /Attach the PDF/ }));

      // The previous conversation's composer is still mounted and empty: nothing is focused yet.
      act(() => {
        jest.advanceTimersByTime(100);
      });
      expect(composer).not.toHaveFocus();

      // The conversation restores its draft: the caret goes at its end.
      composer.value = 'Half a thought\nAttach the PDF';
      act(() => {
        jest.advanceTimersByTime(100);
      });
      expect(composer).toHaveFocus();
      expect(composer.selectionStart).toBe(composer.value.length);
    } finally {
      jest.useRealTimers();
    }
  });
});
