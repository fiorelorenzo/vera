import { render, screen } from '@testing-library/react';
import ChatAudience from '../ChatAudience';
import '@testing-library/jest-dom';

const mockGrant = { create: true, installation: true as boolean | undefined };
let mockConversation: Record<string, unknown> | null;
let mockRoute: string | undefined;

jest.mock('recoil', () => ({ useRecoilValue: () => mockConversation }));
jest.mock('react-router-dom', () => ({ useParams: () => ({ conversationId: mockRoute }) }));
jest.mock('~/store', () => ({
  __esModule: true,
  default: { conversationByIndex: () => 'conversation' },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockGrant.create,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { canShareChats: mockGrant.installation } }),
}));
jest.mock('~/components/Sharing/ChatShare', () => ({
  __esModule: true,
  default: ({ conversationId }: { conversationId: string }) => (
    <div data-testid="chat-audience">{conversationId}</div>
  ),
}));

beforeEach(() => {
  mockGrant.create = true;
  mockGrant.installation = true;
  mockConversation = { conversationId: 'c1', title: 'Offsite' };
  mockRoute = 'c1';
});

const draw = (enabled = true) => render(<ChatAudience isSharedButtonEnabled={enabled} />);

describe('ChatAudience', () => {
  it('is there for a saved chat of a person who may share, under the address it first had too', () => {
    draw();
    expect(screen.getByTestId('chat-audience')).toHaveTextContent('c1');
  });

  it('is there for a chat whose address the router still calls new', () => {
    mockRoute = 'new';
    draw();
    expect(screen.getByTestId('chat-audience')).toBeInTheDocument();
  });

  it.each<[string, () => void]>([
    ['sharing is off', () => void 0],
    ['the role may not share', () => void (mockGrant.create = false)],
    ['the installation may not share', () => void (mockGrant.installation = false)],
    ['the chat is new', () => void (mockConversation = { conversationId: 'new' })],
    ['the chat is not set up', () => void (mockConversation = null)],
    [
      'the chat is temporary',
      () => void (mockConversation = { conversationId: 'c1', isTemporary: true }),
    ],
    ['another chat is being opened', () => void (mockRoute = 'c2')],
  ])('is not there when %s', (name, arrange) => {
    arrange();
    draw(name !== 'sharing is off');
    expect(screen.queryByTestId('chat-audience')).toBeNull();
  });
});
