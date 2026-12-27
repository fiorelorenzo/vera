/**
 * The first minutes and the app around them: `Root`'s redirect and the real end of the screens (`FirstMinutes/account.ts`), so a
 * page that still holds an account as in them after another device ended them cannot go round between the two.
 */
import type { ReactNode } from 'react';
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import FirstMinutes from '~/components/FirstMinutes';
import Root from '../Root';
import store from '~/store';

const mockEnd = jest.fn((..._args: unknown[]) => Promise.resolve());
let mockStep: string | null = null;
let mockConfig: Record<string, unknown> = {};
let mockTerms: { termsAccepted: boolean } | undefined;

jest.mock('~/data-provider', () => ({
  FIRST_MINUTES_STEPS: ['look', 'answer', 'tools', 'notify'],
  useFirstMinutesQuery: () => ({ data: { step: mockStep, ready: true, admin: false } }),
  endFirstMinutes: () => mockEnd(),
  saveFirstMinutesStep: () => Promise.resolve(),
  settleVera: () => Promise.resolve(),
  useVeraQuery: () => ({ data: undefined, isInitialLoading: false }),
  useVeraSave: () => ({ save: jest.fn(), flush: jest.fn() }),
  useGetStartupConfig: () => ({ data: mockConfig, isSuccess: true, isInitialLoading: false }),
  useUserTermsQuery: () => ({ data: mockTerms }),
  useHealthCheck: () => undefined,
  useConversationsInfiniteQuery: () => ({ data: undefined }),
}));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    user: jest.requireActual('recoil').useRecoilValue(jest.requireActual('~/store').default.user),
    isAuthenticated: true,
  }),
}));
jest.mock('~/hooks', () => ({
  useAuthContext: jest.requireMock('~/hooks/AuthContext').useAuthContext,
  useLocalize: () => (key: string) => key,
  useFileMap: () => ({}),
  useAgentsMap: () => ({}),
  useAssistantsMap: () => ({}),
  useReplyAlerts: () => undefined,
  useUnseenBadge: () => undefined,
  useReplyWatcher: () => undefined,
  useSearchEnabled: () => undefined,
  useCatalogWarmup: () => undefined,
  useMessagesRetention: () => undefined,
  useUnseenConversations: () => undefined,
}));
jest.mock('~/routes/useAuthRedirect', () => () => ({ user: {}, isAuthenticated: true }));
jest.mock('~/components/FirstMinutes/useHelp', () => () => ({ rows: [], loading: false }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
  useMediaQuery: () => false,
}));

/* What the app's frame holds besides the page: none of it takes part. */
function mockNothing() {
  return null;
}
function mockThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}
jest.mock('~/Providers', () => ({
  PromptGroupsProvider: mockThrough,
  SetConvoProvider: mockThrough,
  MCPAppsPolicyProvider: mockThrough,
  AgentsMapContext: { Provider: mockThrough },
  AssistantsMapContext: { Provider: mockThrough },
  FileMapContext: { Provider: mockThrough },
}));
jest.mock('~/Providers/ComposerHostContext', () => ({ ComposerHostProvider: mockThrough }));
jest.mock('~/Providers/StreamHostContext', () => ({ StreamHostProvider: mockThrough }));
jest.mock('~/Providers/SteerHostContext', () => ({ SteerHostProvider: mockThrough }));
jest.mock('~/Providers/ChatHostContext', () => ({ ChatHostProvider: mockThrough }));
jest.mock('../ChatSettings', () => mockThrough);
jest.mock('../Record', () => mockNothing);
jest.mock('~/components/UnifiedSidebar', () => ({ UnifiedSidebar: mockNothing }));
jest.mock('~/components/UnifiedSidebar/mobile', () => ({ MobileDrawerScrim: mockNothing }));
jest.mock('~/components/Chat/Messages/Content/Parts/useLazyHighlight', () => ({
  CodeHighlightThrottleContext: { Provider: mockThrough },
  normalizeCodeHighlightThrottleMs: () => 0,
}));
jest.mock('~/components/Nav/KeyboardShortcutsDialog', () => mockNothing);
jest.mock('~/components/Nav/KeyboardDeleteDialog', () => mockNothing);
jest.mock('~/components/System/AnalyticsConsent', () => mockNothing);
jest.mock('~/components/Boot/BootGate', () => ({ __esModule: true, default: mockNothing }));
jest.mock('~/components/Boot/useKeptBoot', () => () => undefined);
jest.mock('~/components/Banners', () => ({ Banner: mockNothing }));
jest.mock('~/components/ui', () => ({ TermsAndConditionsModal: mockNothing }));
jest.mock('~/hooks/useKeyboardShortcuts', () => () => undefined);
jest.mock('~/hooks/useKeyboardInset', () => () => undefined);
jest.mock('~/hooks/useTenantInbox', () => () => undefined);
jest.mock('~/hooks/useNotificationOpen', () => () => undefined);
jest.mock('~/components/RightPanel/useDeepLinkRedirect', () => () => undefined);
jest.mock('~/hooks/Nav/useDrawerDismiss', () => () => ({}));
jest.mock('~/hooks/Nav/useDrawerSwipe', () => () => undefined);
jest.mock('~/hooks/Nav/useSidebarToggle', () => () => ({ setSidebarOpen: jest.fn() }));
jest.mock('~/hooks/Nav/useSidebarState', () => () => ({}));

function Chat() {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      data-testid="chat"
      onClick={() => navigate('/c/new', { replace: true })}
    />
  );
}

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

const open = (path: string) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot
        initializeState={({ set }) =>
          set(store.user, {
            id: 'u1',
            name: 'Elisa Fontana',
            personalization: { firstMinutes: 'look' },
          } as never)
        }
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Root />}>
              <Route path="c/:conversationId" element={<Chat />} />
            </Route>
            <Route path="/welcome/:step?" element={<FirstMinutes />} />
          </Routes>
          <Address />
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

const address = () => screen.getByRole('status').textContent;

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  mockStep = 'look';
  mockConfig = {};
  mockTerms = undefined;
});

it.each(['/c/new', '/welcome'])(
  'lets in an account whose screens ended elsewhere, coming from %s',
  async (path) => {
    mockStep = null;
    open(path);
    expect(await screen.findByTestId('chat')).toBeInTheDocument();
    expect(address()).toBe('/c/new');
    expect(mockEnd).toHaveBeenCalledTimes(1);
  },
);

it('opens the screens in place of the new chat', () => {
  open('/c/new');
  expect(address()).toMatch(/^\/welcome/);
});

it('leaves another address alone', () => {
  open('/c/abc');
  expect(address()).toBe('/c/abc');
});

it.each(['/c/new?prompt=ciao', '/c/new?agent_id=agent_1'])(
  'opens %s as asked, also once the query is off the address',
  (path) => {
    open(path);
    expect(address()).toBe(path);
    fireEvent.click(screen.getByTestId('chat'));
    expect(address()).toBe('/c/new');
    expect(screen.getByTestId('chat')).toBeInTheDocument();
  },
);

it('waits for the terms to be accepted', () => {
  mockConfig = { interface: { termsOfService: { modalAcceptance: true } } };
  mockTerms = { termsAccepted: false };
  const { unmount } = open('/c/new');
  expect(address()).toBe('/c/new');
  unmount();
  mockTerms = { termsAccepted: true };
  open('/c/new');
  expect(address()).toMatch(/^\/welcome/);
});
