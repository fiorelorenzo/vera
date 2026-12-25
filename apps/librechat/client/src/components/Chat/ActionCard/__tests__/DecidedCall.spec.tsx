import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

jest.mock('~/components/Chat/approval/ArgumentsPreview', () => ({
  ArgumentsPreview: ({ request }: { request: { arguments: unknown } }) => (
    <pre data-testid="sent">{JSON.stringify(request.arguments)}</pre>
  ),
  readsAsMessage: () => false,
  parseMessagePreview: () => null,
}));

const mockDecisions = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getApprovalDecisions: () => mockDecisions() },
  };
});

const NAME = 'send_gmail_message_mcp_mail';

function renderDecided(decision: 'approve' | 'edit' | 'reject', output: string) {
  mockDecisions.mockResolvedValue({
    decisions: [
      {
        toolCallId: 'call-1',
        name: NAME,
        decision,
        reason: null,
        outcome: null,
        decidedAt: '2026-12-25T10:00:00.000Z',
      },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DecisionsProvider conversationId="chat-1">
        <DecidedCall
          toolCallId="call-1"
          name={NAME}
          args='{"to":"a@example.com","body":"first","cc":"b@example.com"}'
          output={output}
        />
      </DecisionsProvider>
    </QueryClientProvider>,
  );
}

it.each([
  ['approve', 'Approved'],
  ['reject', 'Declined'],
] as const)('keeps the line of a %s call from the stored decision', async (decision, words) => {
  renderDecided(decision, 'ok');

  expect(await screen.findByTestId('action-card-folded')).toHaveTextContent(words);
  expect(screen.queryByTestId('sent')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('action-card-folded'));
  expect(screen.getByTestId('decided-call-by')).toHaveTextContent(`${words} by you`);
});

it('opens an edited call to what was sent, not to what the voice wrote', async () => {
  renderDecided(
    'edit',
    'The person edited this call on its card before it ran. What was sent in the fields they changed: {"body":"mine","cc":null}. That is what exists, not what you wrote: use it when you report or remember it.\n\nsent',
  );

  fireEvent.click(await screen.findByTestId('action-card-folded'));
  expect(screen.getByTestId('sent').textContent).toBe('{"to":"a@example.com","body":"mine"}');
});
