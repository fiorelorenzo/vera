import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { BrowserLiveProvider } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import BrowserPanelToggle from '~/components/Chat/BrowserPanel/BrowserPanelToggle';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import ActivitySync from '../ActivitySync';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => en[key] ?? key };
});
jest.mock('~/hooks/useTenantAsks', () => ({ useTenantAsks: () => ({ asks: [] }) }));
jest.mock('~/hooks/useTenantRunPanel', () => ({
  useConversationRunsIndex: () => ({ data: undefined }),
}));
jest.mock('@librechat/client', () => ({
  TooltipAnchor: ({ render: node }: { render: React.ReactNode }) => node,
}));

const mockFeed = jest.fn();
jest.mock('~/hooks/useBrowserLive', () => ({
  useBrowserPanelEnabled: () => true,
  useBrowserLiveStream: () => ({ state: null, receivedAt: 0, status: 'idle' }),
  useBrowserActivityStream: (...args: unknown[]) => mockFeed(...args),
}));

const feedOf = (profiles: Array<Record<string, unknown>>, receivedAt = Date.now()) => ({
  state: { at: receivedAt, profiles },
  receivedAt,
  status: 'live',
});
const profile = (extra: Record<string, unknown> = {}) => ({
  name: 'browser',
  label: { en: 'Personal' },
  running: true,
  handoff: false,
  handoffBy: null,
  changedAt: null,
  ...extra,
});

function mount() {
  const queryClient = new QueryClient();
  queryClient.setQueryData([QueryKeys.messages, Constants.NEW_CONVO], []);
  const jotai = createStore();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <JotaiProvider store={jotai}>
          <BrowserLiveProvider>
            <ActivitySync />
            <BrowserPanelToggle />
          </BrowserLiveProvider>
        </JotaiProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ...view, jotai };
}

beforeEach(() => {
  mockFeed.mockReset();
  mockFeed.mockReturnValue({ state: null, receivedAt: 0, status: 'connecting' });
});

describe('the activity feed reaches the head with the panel closed (LOR-983)', () => {
  it('connects the feed whenever the page is visible, panel or not, and none of the panel stream', () => {
    mount();
    expect(mockFeed).toHaveBeenLastCalledWith(true, false);
  });

  it('a profile a worker just navigated turns the header to "In use", and back once it has been still for a few seconds', () => {
    jest.useFakeTimers();
    const now = Date.now();
    mockFeed.mockReturnValue(feedOf([profile({ changedAt: now - 500 })], now));
    mount();
    expect(
      screen.getByRole('button', { name: 'Browser, the assistant is using it' }).textContent,
    ).toBe('In use');
    expect(screen.getByTestId('browser-live-dot').getAttribute('data-driving')).toBe('true');
    act(() => {
      jest.advanceTimersByTime(7000);
    });
    expect(screen.getByRole('button', { name: 'Browser, nothing running' })).toBeTruthy();
    jest.useRealTimers();
  });

  it('a feed with every profile still reads as running and not as in use', () => {
    mockFeed.mockReturnValue(feedOf([profile()]));
    mount();
    expect(screen.getByRole('button', { name: 'Browser, nothing running' })).toBeTruthy();
    expect(screen.getByTestId('browser-live-dot').getAttribute('data-live')).toBe('true');
    expect(screen.getByTestId('browser-live-dot').getAttribute('data-driving')).toBe('false');
  });

  it('a browser approval the person has not been brought to turns the button amber', () => {
    mockFeed.mockReturnValue(feedOf([profile()]));
    const { jotai } = mount();
    act(() => {
      jotai.set(pendingApprovalActionFamily(Constants.NEW_CONVO), {
        actionId: 'a1',
        streamId: 's1',
        createdAt: 1,
        payload: {
          type: 'tool_approval',
          action_requests: [{ name: 'click_mcp_browser', arguments: {}, tool_call_id: 'c1' }],
          review_configs: [{ tool_call_id: 'c1', allowed_decisions: ['approve', 'reject'] }],
        },
      } as never);
    });
    expect(
      screen.getByRole('button', { name: 'Browser, the assistant is waiting for you' }).textContent,
    ).toBe('Needs you');
    expect(screen.getByTestId('browser-live-dot').className).toContain('bg-status-warning');
  });
});
