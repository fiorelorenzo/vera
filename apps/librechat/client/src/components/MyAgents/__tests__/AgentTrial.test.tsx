/**
 * The trial beside a sheet: the draft is saved before a message goes, the message is asked on that draft, the tab keeps
 * which trial it is, a sheet changed since the last answer says so, starting again throws the trial away, and a refusal is
 * said in words. The head's own chat (hooks, stream, list) is a stand-in: it has its own specs.
 */
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TrialPane } from '../trial/TrialHosts';
import type { AgentFields } from '~/data-provider';
import TrialPanel from '../trial/TrialPanel';

const mockPrepare = jest.fn();
const mockDiscard = jest.fn();
const mockAsk = jest.fn();
let mockPane: TrialPane;
let mockMessages: TMessage[] | null = null;
let mockSubmitting = false;

jest.mock('~/data-provider', () => ({
  prepareOwnTrial: (...args: unknown[]) => mockPrepare(...args),
  discardOwnTrial: (draft: string) => mockDiscard(draft),
}));
jest.mock('../trial/TrialHosts', () => ({
  __esModule: true,
  TRIAL_PANE: 7,
  default: ({ pane, children }: { pane: TrialPane; children: ReactNode }) => {
    mockPane = pane;
    return <>{children}</>;
  },
}));
jest.mock('@librechat/chat/react', () => ({
  ...jest.requireActual('@librechat/chat/react'),
  useIsSubmitting: () => mockSubmitting,
  ChatSessionProvider: ({
    children,
  }: {
    children: (session: { messages: TMessage[] | null }) => ReactNode;
  }) => <>{children({ messages: mockMessages })}</>,
}));
jest.mock('~/Providers', () => ({
  useFileMapContext: () => undefined,
  useChatContext: () => ({
    ask: mockAsk,
    conversation: mockPane.conversation,
    isSubmitting: mockSubmitting,
    handleStopGenerating: jest.fn(),
  }),
}));
jest.mock('~/components/Chat/Messages/load', () => ({
  renderMessages: ({ messages }: { messages: TMessage[] }) => (
    <ul>
      {messages.map((message) => (
        <li key={message.messageId}>{message.text}</li>
      ))}
    </ul>
  ),
}));
jest.mock('~/components/Chat/Surface', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Chat/Messages/PrivateText', () => ({
  OwnerTextProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    [key, ...Object.values(values ?? {})].join(' '),
}));

const DRAFT = 'd'.repeat(24);
const fields: AgentFields = {
  name: 'Ledger',
  look: {},
  answer: {},
  instructions: 'Read the invoices.',
  model: null,
  connectors: [],
};
const KEY = 'vera.agentSheet.u1.new';

const message = (messageId: string, text: string, isCreatedByUser: boolean) =>
  ({ messageId, text, isCreatedByUser, parentMessageId: null }) as unknown as TMessage;

const panel = (sheet: AgentFields = fields, onBusy?: (busy: boolean) => void) => (
  <RecoilRoot>
    <QueryClientProvider client={new QueryClient()}>
      <TrialPanel
        storageKey={KEY}
        fields={sheet}
        agentId="a1"
        face={null}
        serviceName={(server) => server}
        titled
        onBusy={onBusy}
      />
    </QueryClientProvider>
  </RecoilRoot>
);

const field = () => screen.getByRole('textbox', { name: 'com_own_agents_trial_placeholder' });
const send = (words: string) => {
  fireEvent.change(field(), { target: { value: words } });
  fireEvent.click(screen.getByTestId('send-button'));
};
const kept = () => JSON.parse(sessionStorage.getItem(`${KEY}.trial`) ?? 'null');

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  mockMessages = null;
  mockSubmitting = false;
  mockPrepare.mockResolvedValue({ draft: DRAFT, dropped: [] });
  mockDiscard.mockResolvedValue({ ok: true });
});

it('saves the sheet in the draft, then asks on that draft', async () => {
  render(panel());
  expect(screen.getByText('com_own_agents_trial_empty')).toBeInTheDocument();
  let asked: TConversation | null = null;
  mockAsk.mockImplementation(() => {
    asked = mockPane.conversation;
  });

  send('  What is due?  ');

  await waitFor(() => expect(mockAsk).toHaveBeenCalledTimes(1));
  expect(mockPrepare).toHaveBeenCalledWith(fields, { draft: undefined, edit: 'a1' });
  expect(mockAsk.mock.calls[0][0]).toEqual({ text: 'What is due?' });
  expect(asked).toMatchObject({
    conversationId: 'new',
    agent_id: `agent_own_${DRAFT}`,
    spec: `own-${DRAFT}`,
  });
  await waitFor(() => expect(field()).toHaveValue(''));
  expect(kept()).toEqual({ draft: DRAFT, said: fields });
});

it('comes back to the trial of this tab, and says when the sheet changed since it answered', () => {
  sessionStorage.setItem(
    `${KEY}.trial`,
    JSON.stringify({ draft: DRAFT, conversationId: 'c1', said: fields }),
  );
  mockMessages = [message('1', 'Hi', true), message('2', 'Hello', false)];
  const view = render(panel());

  expect(mockPane.conversation).toMatchObject({ conversationId: 'c1' });
  expect(screen.getByText('Hello')).toBeInTheDocument();
  expect(screen.queryByText('com_own_agents_trial_newer')).toBeNull();

  view.rerender(panel({ ...fields, instructions: 'Read them twice.' }));
  expect(screen.getByRole('status')).toHaveTextContent('com_own_agents_trial_newer');
});

it('starts a new chat when the head no longer names the one it was in', async () => {
  sessionStorage.setItem(
    `${KEY}.trial`,
    JSON.stringify({ draft: DRAFT, conversationId: 'c1', said: fields }),
  );
  mockPrepare.mockResolvedValue({ draft: DRAFT, trial: 'c2', dropped: [] });
  render(panel());

  send('Again');

  await waitFor(() => expect(mockAsk).toHaveBeenCalled());
  expect(mockPane.conversation).toMatchObject({ conversationId: 'new' });
});

it('throws the trial away on Start again', () => {
  sessionStorage.setItem(
    `${KEY}.trial`,
    JSON.stringify({ draft: DRAFT, conversationId: 'c1', said: fields }),
  );
  render(panel());

  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_trial_restart' }));

  expect(mockDiscard).toHaveBeenCalledWith(DRAFT);
  expect(field()).toHaveFocus();
  expect(kept()).toBeNull();
  expect(mockPane.conversation).toMatchObject({ conversationId: 'new' });
  expect(screen.queryByRole('button', { name: 'com_own_agents_trial_restart' })).toBeNull();
});

it('neither starts again nor lets the sheet be saved while a message is on its way', async () => {
  sessionStorage.setItem(`${KEY}.trial`, JSON.stringify({ draft: DRAFT, said: fields }));
  mockPrepare.mockReturnValue(new Promise(() => {}));
  const onBusy = jest.fn();
  render(panel(fields, onBusy));

  send('Hi');

  await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(true));
  expect(screen.getByRole('button', { name: 'com_own_agents_trial_restart' })).toBeDisabled();
});

it('says in words why the trial did not start, and keeps the words typed', async () => {
  mockPrepare.mockRejectedValue({ response: { data: { code: 'not_ready' } } });
  render(panel());

  send('Hi');

  expect(await screen.findByRole('alert')).toHaveTextContent('com_own_agents_err_not_ready');
  expect(field()).toHaveValue('Hi');
  expect(mockAsk).not.toHaveBeenCalled();
});
