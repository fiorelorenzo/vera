import { RecoilRoot } from 'recoil';
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { HelpRow } from '~/components/FirstMinutes/help';
import StillMissing from '../StillMissing';

const mockNavigate = jest.fn();
let mockConversations: unknown[] = [];
let mockRows: HelpRow[] = [];

jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('~/data-provider', () => ({
  useConversationsInfiniteQuery: () => ({
    data: { pages: [{ conversations: mockConversations }] },
  }),
}));
jest.mock('~/components/FirstMinutes/useHelp', () => () => ({ rows: mockRows, loading: false }));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'u1' }, token: 'tok', isAuthenticated: true }),
  useLocalize: () => (key: string) => key,
}));

const offered: HelpRow = {
  kind: 'work',
  connected: false,
  products: [
    {
      id: 'linear',
      name: 'Linear',
      logo: { kind: 'catalog', id: 'linear' },
      connected: false,
      action: { type: 'wizard', door: 'supported', extra: {} },
    },
  ],
};

const show = () =>
  render(
    <RecoilRoot>
      <StillMissing />
    </RecoilRoot>,
  );

const setPermission = (permission: string) =>
  Object.defineProperty(window, 'Notification', { configurable: true, value: { permission } });

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  mockConversations = [];
  mockRows = [offered];
  setPermission('default');
});

it('holds only what is missing, and leads to it', () => {
  show();
  expect(screen.getByText('com_missing_account')).toBeInTheDocument();
  expect(screen.getByText('com_missing_notifications_off')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_welcome_tools_connect' }));
  expect(mockNavigate).toHaveBeenCalledWith('/settings?area=my-connections');
});

it('leaves out an account that is connected or that cannot be, and blocked notifications offer no button', () => {
  mockRows = [{ ...offered, connected: true }];
  setPermission('denied');
  show();
  expect(screen.queryByText('com_missing_account')).toBeNull();
  expect(screen.getByText('com_missing_notifications_blocked')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_missing_turn_on' })).toBeNull();
});

it('is not there with nothing missing, or once the person has chats', () => {
  mockRows = [];
  setPermission('granted');
  const { container, unmount } = show();
  expect(container).toBeEmptyDOMElement();
  unmount();
  setPermission('default');
  mockConversations = [{}];
  expect(show().container).toBeEmptyDOMElement();
});

it('stays hidden once hidden', () => {
  const { unmount } = show();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_hide' }));
  expect(screen.queryByTestId('still-missing')).toBeNull();
  unmount();
  expect(show().container).toBeEmptyDOMElement();
});
