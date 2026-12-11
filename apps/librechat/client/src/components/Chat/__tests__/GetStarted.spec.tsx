import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import GetStarted from '../GetStarted';

const mockNavigate = jest.fn();
const mockSetValue = jest.fn();
const mockSubscribe = jest.fn();
let mockPages: Array<{ conversations: unknown[] }> | undefined;
let mockMine: string[] = [];

jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('@librechat/client', () => ({
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
  Button: ({ children, ...rest }: React.ComponentProps<'button'>) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
}));
jest.mock('~/data-provider', () => ({
  useConversationsInfiniteQuery: () => ({ data: mockPages ? { pages: mockPages } : undefined }),
}));
jest.mock('~/components/Connections/useConnections', () => ({
  useConnections: () => ({ data: { mine: mockMine } }),
}));
jest.mock('~/hooks/useTenantInbox', () => ({ subscribeToPush: (t: string) => mockSubscribe(t) }));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'u1' }, token: 'tok', isAuthenticated: true }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/Providers', () => ({ useChatFormContext: () => ({ setValue: mockSetValue }) }));

function setPermission(value: string, request?: () => Promise<string>) {
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: { permission: value, requestPermission: request ?? jest.fn() },
  });
}

const renderCard = () =>
  render(
    <RecoilRoot>
      <GetStarted />
    </RecoilRoot>,
  );

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  mockPages = [{ conversations: [] }];
  mockMine = [];
  setPermission('default');
});

describe('GetStarted', () => {
  it('shows the three steps to a person with no conversations', () => {
    renderCard();
    expect(screen.getByText('com_ui_get_started')).toBeInTheDocument();
    expect(screen.getByText('com_ui_get_started_progress')).toBeInTheDocument();
    expect(screen.getByText('com_ui_get_started_notifications_reason')).toBeInTheDocument();
    fireEvent.click(screen.getByText('com_ui_get_started_accounts_action'));
    expect(mockNavigate).toHaveBeenCalledWith('/settings?area=my-connections');
  });

  it('is not shown to a person who already has a conversation, or before the list answers', () => {
    mockPages = [{ conversations: [{}] }];
    const { container, rerender } = renderCard();
    expect(container).toBeEmptyDOMElement();
    mockPages = undefined;
    rerender(
      <RecoilRoot>
        <GetStarted />
      </RecoilRoot>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('turns notifications on and subscribes, then shows that step done', async () => {
    const request = jest.fn().mockResolvedValue('granted');
    setPermission('default', request);
    renderCard();
    await act(async () => {
      fireEvent.click(screen.getByText('com_ui_get_started_notifications_action'));
    });
    expect(mockSubscribe).toHaveBeenCalledWith('tok');
    expect(screen.getByText('com_ui_get_started_notifications_on')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_get_started_notifications_action')).toBeNull();
  });

  it('marks connected accounts done and a tried prompt done without sending anything', () => {
    mockMine = ['gmail'];
    renderCard();
    expect(screen.getByText('com_ui_get_started_accounts_done')).toBeInTheDocument();
    fireEvent.click(screen.getByText('com_ui_get_started_prompt_agenda'));
    expect(mockSetValue).toHaveBeenCalledWith('text', 'com_ui_get_started_prompt_agenda', {
      shouldDirty: true,
      shouldTouch: true,
    });
    expect(localStorage.getItem('get-started:tried:u1')).toBe('1');
  });

  it('disappears once the three steps are done', () => {
    mockMine = ['gmail'];
    setPermission('granted');
    localStorage.setItem('get-started:tried:u1', '1');
    const { container } = renderCard();
    expect(container).toBeEmptyDOMElement();
  });

  it('stays hidden after the person hides it, and remembers it', () => {
    const { container, unmount } = renderCard();
    fireEvent.click(screen.getByText('com_ui_get_started_hide'));
    expect(container).toBeEmptyDOMElement();
    unmount();
    expect(renderCard().container).toBeEmptyDOMElement();
  });
});
