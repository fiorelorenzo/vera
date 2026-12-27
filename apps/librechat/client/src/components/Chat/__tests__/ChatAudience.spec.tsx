import { act, render, screen } from '@testing-library/react';
import ChatAudience from '../ChatAudience';
import '@testing-library/jest-dom';

const mockGrant = { create: true, installation: true as boolean | undefined };
let mockConversation: Record<string, unknown> | null;
let mockRoute: string | undefined;
let mockOpen: string | null;

jest.mock('recoil', () => ({
  useRecoilValue: (state: string) => (state === 'open' ? mockOpen : mockConversation),
}));
jest.mock('~/components/Sharing/chatShareState', () => ({ chatShareOpenState: 'open' }));
jest.mock('~/utils', () => jest.requireActual('~/utils/conversation'));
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
  mockOpen = null;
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

  it('opens the panel of a temporary chat from its menu, without showing a button', () => {
    mockConversation = { conversationId: 'c1', isTemporary: true };
    mockOpen = 'c1';
    draw();
    expect(screen.getByTestId('chat-audience').parentElement).toHaveClass('sr-only');
  });

  it('gives the focus back to the chat’s menu when a temporary chat’s panel closes', () => {
    jest.useFakeTimers();
    mockConversation = { conversationId: 'c1', isTemporary: true };
    mockOpen = 'c1';
    const page = () => (
      <>
        <button type="button" id="export-menu-button" aria-label="menu" />
        <ChatAudience isSharedButtonEnabled />
      </>
    );
    const { rerender } = render(page());
    mockOpen = null;
    rerender(page());
    act(() => {
      jest.runAllTimers();
    });
    expect(screen.getByRole('button', { name: 'menu' })).toHaveFocus();
    expect(screen.queryByTestId('chat-audience')).toBeNull();
    jest.useRealTimers();
  });

  it.each<[string, () => void]>([
    ['sharing is off', () => void 0],
    ['the role may not share', () => void (mockGrant.create = false)],
    ['the installation may not share', () => void (mockGrant.installation = false)],
    ['the chat is new', () => void (mockConversation = { conversationId: 'new' })],
    ['the chat is not set up', () => void (mockConversation = null)],
    [
      'the chat is temporary and its panel was not asked for',
      () => void (mockConversation = { conversationId: 'c1', isTemporary: true }),
    ],
    ['another chat is being opened', () => void (mockRoute = 'c2')],
  ])('is not there when %s', (name, arrange) => {
    arrange();
    draw(name !== 'sharing is off');
    expect(screen.queryByTestId('chat-audience')).toBeNull();
  });
});
