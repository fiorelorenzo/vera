import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import NotifyStep from '../NotifyStep';

const mockSubscribe = jest.fn();

jest.mock('~/components/Nav/SettingsTabs/Account/InitiativeSwitch', () => () => (
  <div data-testid="rounds" />
));
jest.mock('~/hooks/useTenantInbox', () => ({ subscribeToPush: (t: string) => mockSubscribe(t) }));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ token: 'tok' }),
  useLocalize: () => (key: string) => key,
}));

function setNotification(permission: string, answer = permission) {
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: { permission, requestPermission: jest.fn(async () => answer) },
  });
}

afterEach(() => {
  Reflect.deleteProperty(window, 'Notification');
});

it('turns notifications on, and says so from the browser', async () => {
  setNotification('default', 'granted');
  render(<NotifyStep rounds={false} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /com_welcome_notify_on/ }));
  });
  expect(mockSubscribe).toHaveBeenCalledWith('tok');
  expect(screen.getByText('com_settings_reach_granted')).toBeInTheDocument();
  expect(screen.queryByTestId('rounds')).toBeNull();
});

it('says they are blocked where the person refused, with no button to ask again', async () => {
  setNotification('default', 'denied');
  render(<NotifyStep rounds />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /com_welcome_notify_on/ }));
  });
  expect(screen.getByText('com_settings_reach_denied_text')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
  expect(mockSubscribe).not.toHaveBeenCalled();
  expect(screen.getByTestId('rounds')).toBeInTheDocument();
});
