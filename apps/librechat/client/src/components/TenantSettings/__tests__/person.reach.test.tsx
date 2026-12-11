import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import DeviceReach from '../person/DeviceReach';

const mockSubscribe = jest.fn();
let mockCanInstall = false;

jest.mock('@librechat/client', () => ({
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
  Button: ({
    children,
    loading,
    ...rest
  }: React.ComponentProps<'button'> & { loading?: boolean }) => (
    <button type="button" data-loading={loading} {...rest}>
      {children}
    </button>
  ),
}));
jest.mock('~/hooks/useTenantInbox', () => ({ subscribeToPush: (t: string) => mockSubscribe(t) }));
jest.mock('~/utils/installPrompt', () => ({
  askInstall: jest.fn(),
  installPromptAvailable: () => mockCanInstall,
  subscribeInstallPrompt: () => () => undefined,
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ token: 'tok' }),
  useLocalize: () => (key: string) => key,
}));

function setup(
  permission: string,
  request?: () => Promise<string>,
  ua = 'Mozilla/5.0 (X11; Linux)',
) {
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: { permission, requestPermission: request ?? jest.fn() },
  });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: ua });
  window.matchMedia = jest.fn().mockReturnValue({ matches: false }) as never;
}

beforeEach(() => {
  mockSubscribe.mockReset();
  mockCanInstall = false;
});

describe('DeviceReach', () => {
  it('asks with the reason when notifications were never asked, and subscribes on yes', async () => {
    const request = jest.fn().mockResolvedValue('granted');
    setup('default', request);
    render(<DeviceReach />);
    expect(screen.getByText('com_settings_reach_default')).toBeInTheDocument();
    expect(screen.getByText('com_settings_reach_reason')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByText('com_settings_reach_ask'));
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(mockSubscribe).toHaveBeenCalledWith('tok');
    expect(screen.getByText('com_settings_reach_granted')).toBeInTheDocument();
  });

  it('says when they are on and offers a test, not a second ask', () => {
    setup('granted');
    render(<DeviceReach />);
    expect(screen.getByText('com_settings_reach_granted')).toBeInTheDocument();
    expect(screen.getByText('com_settings_reach_test')).toBeInTheDocument();
    expect(screen.queryByText('com_settings_reach_ask')).toBeNull();
  });

  it('explains how to unblock and never offers to ask again when the browser blocked them', () => {
    setup('denied');
    render(<DeviceReach />);
    expect(screen.getByText('com_settings_reach_denied')).toBeInTheDocument();
    expect(screen.getByText('com_settings_reach_unblock_2')).toBeInTheDocument();
    expect(screen.getByText('com_settings_reach_reload')).toBeInTheDocument();
    expect(screen.queryByText('com_settings_reach_ask')).toBeNull();
  });

  it('shows the Home screen steps on an iPhone that has not installed the app', () => {
    setup('default', undefined, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
    render(<DeviceReach />);
    expect(screen.getByText('com_settings_reach_needs_install')).toBeInTheDocument();
    expect(screen.getByText('com_settings_reach_home_2')).toBeInTheDocument();
    expect(screen.queryByText('com_settings_reach_ask')).toBeNull();
  });

  it('offers the install button only when the browser can install the app', () => {
    setup('granted', undefined, 'Mozilla/5.0 (Linux; Android 14)');
    const { unmount } = render(<DeviceReach />);
    expect(screen.queryByText('com_settings_reach_install')).toBeNull();
    unmount();
    mockCanInstall = true;
    render(<DeviceReach />);
    expect(screen.getByText('com_settings_reach_install')).toBeInTheDocument();
  });
});
