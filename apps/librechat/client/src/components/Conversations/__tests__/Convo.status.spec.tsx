import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';

let mockIsUnseen = false;

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  useToastContext: () => ({ showToast: jest.fn() }),
  Spinner: ({ className, size }: { className?: string; size?: string | number }) => (
    <svg data-testid="status-ring" className={className} data-size={size} />
  ),
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useShiftKey: () => false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: false } }),
  useUpdateConversationMutation: () => ({ mutateAsync: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
  useProjectName: () => 'Scheduling',
}));

jest.mock('react-router-dom', () => ({
  useParams: () => ({ conversationId: 'other-convo' }),
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => [],
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    conversationIdByIndex: () => 'conversationIdByIndex',
  },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  logger: { error: jest.fn() },
  setDocumentTitle: jest.fn(),
  isConversationUnseen: () => mockIsUnseen,
  hasRealTitle: (title: string) => !!title && title !== 'New Chat',
}));

jest.mock('../ConvoOptions', () => ({
  ConvoOptions: () => <div data-testid="convo-options" />,
}));

jest.mock('../ConversationEndpointIcon', () => ({
  __esModule: true,
  default: ({ working }: { working?: boolean }) => (
    <div data-testid="convo-icon" data-working={working ? 'true' : 'false'} />
  ),
}));

jest.mock('../RenameForm', () => ({
  __esModule: true,
  default: () => <form data-testid="rename-form" />,
}));

import Conversation from '../Convo';

const conversation = {
  conversationId: 'convo-1',
  title: 'Tool Approval UI',
} as TConversation;

const renderRow = (
  props: { isGenerating?: boolean; isWaiting?: boolean; convo?: TConversation } = {},
) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DndProvider backend={HTML5Backend}>
        <Conversation
          conversation={props.convo ?? conversation}
          retainView={jest.fn()}
          toggleNav={jest.fn()}
          isGenerating={props.isGenerating}
          isWaiting={props.isWaiting}
          showProjectBadge
        />
      </DndProvider>
    </QueryClientProvider>,
  );

const rowButton = () => screen.getByRole('button', { name: /^com_ui_conversation_label/ });
const unreadDot = () => screen.queryByTestId('convo-unread-dot');

describe('Conversation row status', () => {
  beforeEach(() => {
    mockIsUnseen = false;
  });

  it('shows a running chat as the face alone, with no loader over or instead of it', () => {
    renderRow({ isGenerating: true });

    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    const icon = screen.getByTestId('convo-icon');
    expect(icon).toHaveAttribute('data-working', 'true');
    expect(rowButton()).toContainElement(icon);
    expect(rowButton()).toHaveAccessibleName('com_ui_conversation_label, com_ui_generating');
    /* The trailing slot used to hold the spinner in place of the menu, so a running chat
       could not be renamed or archived from the list. */
    fireEvent.contextMenu(screen.getByTestId('convo-item'));
    expect(screen.getByTestId('convo-options')).toBeInTheDocument();
  });

  it('names a running chat that is paused for the person as waiting', () => {
    renderRow({ isGenerating: true, isWaiting: true });
    expect(rowButton()).toHaveAccessibleName('com_ui_conversation_label, com_face_line_waiting');
  });

  it('draws no icon and no empty slot on an idle row, at the running row height', () => {
    const idle = renderRow();
    const idleItem = screen.getByTestId('convo-item').className;
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon-slot')).not.toBeInTheDocument();
    idle.unmount();

    renderRow({ isGenerating: true });
    expect(screen.getByTestId('convo-item').className).toBe(idleItem);
    expect(screen.getByTestId('convo-icon-slot')).toHaveClass('size-5');
  });

  it('marks an unseen reply at the end of the row and in the title weight', () => {
    mockIsUnseen = true;
    renderRow();

    const title = screen.getByText('Tool Approval UI').parentElement;
    expect(rowButton().lastElementChild).toBe(unreadDot());
    expect(rowButton()).toHaveAccessibleName('com_ui_conversation_label, com_ui_unread');
    expect(title).toHaveClass('font-semibold');
  });

  it('shows only the working face when a chat with an unseen reply runs again', () => {
    mockIsUnseen = true;
    renderRow({ isGenerating: true });

    expect(screen.getByTestId('convo-icon')).toHaveAttribute('data-working', 'true');
    expect(unreadDot()).toBeNull();
    expect(rowButton()).toHaveAccessibleName('com_ui_conversation_label, com_ui_generating');
    expect(screen.getByText('Tool Approval UI').parentElement).not.toHaveClass('font-semibold');
  });

  it('draws no status on an idle, read chat', () => {
    renderRow();

    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    expect(unreadDot()).toBeNull();
    expect(rowButton()).toHaveAccessibleName('com_ui_conversation_label');
  });

  it('names the project of a filed chat listed under Chats', () => {
    renderRow({ convo: { ...conversation, chatProjectId: 'project-1' } as TConversation });

    expect(screen.getByTestId('convo-project-badge')).toHaveAttribute('title', 'com_ui_in_project');
    expect(rowButton()).toHaveAccessibleDescription('com_ui_in_project');
  });
});
