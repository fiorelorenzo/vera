/**
 * A chat of a deleted agent of the person's own: no composer, the refusal's sentence and a new chat with the first agent.
 * Every other chat keeps its composer, and with the switch off nothing changes.
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import GoneAgent from '../GoneAgent';

const mockNewConversation = jest.fn();
let mockOn = true;
let mockLate: { name: string }[] = [];
const mockKept = 'c'.repeat(24);
const GONE = 'd'.repeat(24);

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: {
      ...(mockOn ? { ownAgents: true } : {}),
      modelSpecs: {
        list: [
          {
            name: 'vera',
            label: 'Assistant',
            softDefault: true,
            preset: { endpoint: 'agents', agent_id: 'a_vera' },
          },
          { name: `own-${mockKept}`, label: 'Ledger', preset: { endpoint: 'agents' } },
          ...mockLate,
        ],
      },
    },
  }),
}));
jest.mock('~/Providers', () => ({
  useChatContext: () => ({ newConversation: mockNewConversation }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

beforeEach(() => {
  mockOn = true;
  mockLate = [];
  jest.clearAllMocks();
});

function open(conversation: Partial<TConversation>, client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <GoneAgent conversation={conversation as TConversation}>
        <textarea aria-label="composer" />
      </GoneAgent>
    </QueryClientProvider>,
  );
}

it('says the agent is gone in the composer’s place and starts a chat with the first one', async () => {
  open({ conversationId: 'c1', agent_id: `agent_own_${GONE}` });
  const notice = await screen.findByTestId('gone-agent');
  expect(notice).toHaveTextContent('com_error_own_agent_gone');
  expect(screen.queryByRole('textbox', { name: 'composer' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_new_chat_with' }));
  expect(mockNewConversation).toHaveBeenCalledWith({
    preset: expect.objectContaining({ spec: 'vera', agent_id: 'a_vera' }),
  });
});

it('reads the config again before saying an agent made elsewhere is gone', async () => {
  const client = new QueryClient();
  const read = jest.spyOn(client, 'invalidateQueries').mockImplementation(async () => {
    mockLate = [{ name: `own-${GONE}` }];
  });
  open({ conversationId: 'c1', agent_id: `agent_own_${GONE}` }, client);
  await screen.findByRole('textbox', { name: 'composer' });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('textbox', { name: 'composer' })).toBeInTheDocument();
  expect(screen.queryByTestId('gone-agent')).toBeNull();
});

it.each([
  ['an agent they still have', true, { agent_id: `agent_own_${mockKept}` }],
  ['an installation agent', true, { agent_id: 'a_vera', spec: 'vera' }],
  ['any chat with the switch off', false, { agent_id: `agent_own_${GONE}` }],
])('keeps the composer for %s', async (_what, on, conversation) => {
  mockOn = on;
  open(conversation);
  await Promise.resolve();
  expect(screen.getByRole('textbox', { name: 'composer' })).toBeInTheDocument();
  expect(screen.queryByTestId('gone-agent')).toBeNull();
});
