import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import FirstBriefReturn from '../FirstBriefReturn';
import { readFirstBrief, sendFirstBrief } from '../firstSteps';

const PROJECT = 'a'.repeat(24);
const mockNavigate = jest.fn();
let mockConversation: { conversationId: string; chatProjectId: string };

jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('recoil', () => ({ useRecoilValue: () => mockConversation }));
jest.mock('~/store', () => ({
  __esModule: true,
  default: { conversationByIndex: () => null },
}));
jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({ data: { activeJobIds: ['chat-1'] } }),
}));

const open = (words: string, projectId = PROJECT) => {
  mockConversation = { conversationId: 'chat-1', chatProjectId: projectId };
  const client = new QueryClient();
  client.setQueryData([QueryKeys.messages, 'chat-1'], [{ isCreatedByUser: true, text: words }]);
  render(
    <QueryClientProvider client={client}>
      <FirstBriefReturn index={0} />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  sessionStorage.clear();
  mockNavigate.mockClear();
});

it('goes back to the project once the chat of the words is running', () => {
  sendFirstBrief(PROJECT, 'A dinner', false);
  open('A dinner');
  expect(mockNavigate).toHaveBeenCalledWith(`/projects/${PROJECT}`);
});

it('stays where others read the project, and remembers the chat', () => {
  sendFirstBrief(PROJECT, 'A dinner', true);
  open('A dinner');
  expect(mockNavigate).not.toHaveBeenCalled();
  expect(readFirstBrief(PROJECT)?.conversationId).toBe('chat-1');
});

it('leaves alone another chat, of this project or of another', () => {
  sendFirstBrief(PROJECT, 'A dinner', false);
  open('Something else');
  open('A dinner', 'b'.repeat(24));
  expect(mockNavigate).not.toHaveBeenCalled();
});
