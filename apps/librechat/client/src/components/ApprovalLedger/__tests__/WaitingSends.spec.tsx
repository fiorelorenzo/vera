/**
 * A chat paused on messages is answered on the Approvals page, on the thread's card, from its stored status.
 */
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import WaitingSection from '../WaitingSection';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));
jest.mock('~/hooks/useTenantAsks', () => ({
  ...jest.requireActual('~/hooks/useTenantAsks'),
  useTenantAsks: () => ({ asks: [], answerGate: jest.fn(), answered: true, failed: false }),
}));
const mockMutate = jest.fn();
jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({ data: { waitingJobIds: ['convo-9'] } }),
  useGetStartupConfig: () => ({ data: {} }),
  useGetConvoIdQuery: () => ({ data: { endpoint: 'agents', agent_id: 'agent-1' } }),
  useGetMessagesByConvoId: () => ({ data: [] }),
  useSubmitToolApprovalMutation: () => ({ mutate: mockMutate }),
}));
jest.mock('~/data-provider/SSE/queries', () => ({
  streamStatusQueryKey: (id: string) => ['streamStatus', id],
  fetchStreamStatus: async () => ({
    active: true,
    createdAt: 5,
    pendingAction: {
      actionId: 'action-1',
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'release_mcp_pigeon',
            tool_call_id: 'a',
            arguments: { loft: 'loft-7', note: 'one' },
            message: {
              channel: 'pigeon',
              label: 'Pigeon post',
              fields: { to: ['loft'], text: 'note' },
              editable: ['note'],
            },
          },
        ],
        review_configs: [],
      },
    },
  }),
}));
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => ({
  useChatApprovalHost: () => ({ readFields: () => null }),
}));
jest.mock('~/hooks/MCP/useMCPConnectors', () => ({
  useMCPConnectors: () => new Map(),
  resolveConnector: () => ({ name: 'pigeon', title: 'Pigeon', logo: null }),
}));
jest.mock('~/components/Logo/logo', () => ({ useLogo: () => null }));
jest.mock('~/hooks/Nav/useTenantSections', () => () => ({ sees: () => true }));
jest.mock('~/components/PublishedArtifacts/usePublishedArtifacts', () => ({
  usePublishedArtifacts: () => ({ data: { items: [] } }),
}));
jest.mock('~/hooks/useBrowserLive', () => ({ useBrowserPanelEnabled: () => true }));

it('draws the card of a chat paused on messages and posts its answer with the chat fields', async () => {
  jest.spyOn(request, 'get').mockResolvedValue({
    chats: [
      { conversationId: 'convo-9', title: 'Price page', tools: ['release'], app: 'Ledger Desk' },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <WaitingSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByTestId('send-card')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Price page' })).toHaveAttribute('href', '/c/convo-9');
  expect(screen.queryByTestId('row')).not.toBeInTheDocument();
  expect(screen.getByTestId('from-app')).toHaveTextContent('From the app Ledger Desk');
  fireEvent.click(screen.getByTestId('send-all'));
  expect(mockMutate.mock.calls[0][0]).toMatchObject({
    conversationId: 'convo-9',
    agent_id: 'agent-1',
    actionId: 'action-1',
    decisions: [{ tool_call_id: 'a', decision: 'approve' }],
  });
});
