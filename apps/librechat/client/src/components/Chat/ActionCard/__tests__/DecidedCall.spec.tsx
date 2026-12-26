import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToolContentPendingContext, ToolContentRequestContext } from '@librechat/chat/react';
import type { StoredDecision } from 'librechat-data-provider';
import DecidedCall from '../DecidedCall';
import { DecisionsProvider } from '../decisions';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<number, string>) =>
      (en[key] ?? key).replace(/\{\{(\d+)\}\}/g, (_m, index) => values?.[Number(index)] ?? ''),
  };
});

const mockDecisions = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getApprovalDecisions: () => mockDecisions() },
  };
});

const NAME = 'send_gmail_message_mcp_mail';

function renderDecided(
  decision: 'approve' | 'edit' | 'reject',
  output: string,
  row: Partial<StoredDecision> = {},
  previewed?: { request: () => void },
) {
  mockDecisions.mockResolvedValue({
    decisions: [
      {
        toolCallId: 'call-1',
        name: NAME,
        decision,
        reason: null,
        outcome: null,
        decidedAt: '2026-12-25T10:00:00.000Z',
        messageId: null,
        withheld: null,
        ...row,
      },
    ],
  });
  const card = (
    <DecidedCall
      toolCallId="call-1"
      name={NAME}
      args='{"to":"a@example.com","body":"first","cc":"b@example.com"}'
      output={output}
    />
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DecisionsProvider conversationId="chat-1">
        {previewed == null ? (
          card
        ) : (
          <ToolContentRequestContext.Provider value={previewed.request}>
            <ToolContentPendingContext.Provider value={true}>
              {card}
            </ToolContentPendingContext.Provider>
          </ToolContentRequestContext.Provider>
        )}
      </DecisionsProvider>
    </QueryClientProvider>,
  );
}

const ASKED = { ask: 'Send the mail to a@example.com?', done: 'Mail sent to a@example.com' };

it.each([
  ['approve', 'Mail sent to a@example.com', 'Approved'],
  ['reject', 'You said no', 'Declined'],
] as const)('keeps the line of a %s call from the stored decision', async (decision, words, by) => {
  renderDecided(decision, 'ok', { asked: ASKED });

  expect(await screen.findByTestId('action-card-folded')).toHaveTextContent(words);
  expect(screen.queryByTestId('decided-call-ran')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('action-card-folded'));
  expect(screen.getByTestId('decided-call-by')).toHaveTextContent(`${by} by you`);
});

it('opens an edited call to what was sent, not to what the voice wrote', async () => {
  renderDecided(
    'edit',
    'The person edited this call on its card before it ran. What was sent in the fields they changed: {"body":"mine","cc":null}. That is what exists, not what you wrote: use it when you report or remember it.\n\nsent',
  );

  fireEvent.click(await screen.findByTestId('action-card-folded'));
  const ran = screen.getByTestId('decided-call-ran').textContent;
  expect(ran).toContain('mine');
  expect(ran).not.toContain('first');
  expect(ran).not.toContain('b@example.com');
});

it('asks for the stored part of a previewed call when its line opens, and draws nothing cut', async () => {
  const request = jest.fn();
  renderDecided('approve', 'sent', {}, { request });

  const line = await screen.findByTestId('action-card-folded');
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(line);
  expect(request).toHaveBeenCalled();
  expect(screen.queryByTestId('decided-call-ran')).not.toBeInTheDocument();
});

it('asks for the stored part of an edited call whose note the preview cut', async () => {
  const request = jest.fn();
  renderDecided(
    'edit',
    'The person edited this call on its card before it ran. What was sent in the fields they changed: {"body":"mi\\n…\\nsent',
    {},
    { request },
  );

  fireEvent.click(await screen.findByTestId('action-card-folded'));
  expect(request).toHaveBeenCalled();
  expect(screen.queryByTestId('decided-call-ran')).not.toBeInTheDocument();
});

it.each([
  [{ withheld: 'refused' as const }, 'Approved, not sent'],
  [{ outcome: 'unknown' as const }, 'Approved, outcome unknown'],
])('never ticks a call that did not surely run (%o)', async (row, words) => {
  renderDecided('approve', 'x', { ...row, asked: ASKED });

  const line = await screen.findByTestId('action-card-folded');
  expect(line).toHaveTextContent(words);
  expect(line).not.toHaveTextContent(ASKED.done);
  expect(line.querySelector('.text-status-success')).toBeNull();
});
