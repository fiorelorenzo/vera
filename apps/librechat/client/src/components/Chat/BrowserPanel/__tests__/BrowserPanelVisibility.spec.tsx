import React from 'react';
import { RecoilRoot, useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { Provider as JotaiProvider, createStore, useSetAtom } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { ChatContext } from '~/Providers/ChatContext';
import { isSubmittingFamily, pendingApprovalActionFamily } from '@librechat/chat/react';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { RightPanelProvider } from '~/components/RightPanel/RightPanelContext';
import ActivitySync from '~/hooks/Activity/ActivitySync';
import store from '~/store';
import { BrowserLiveProvider } from '../BrowserLiveContext';
import BrowserPanelAuto from '../BrowserPanelAuto';
import BrowserPanelBody from '../BrowserPanelBody';

jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      en[key]?.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/hooks/MCP', () => ({ useMCPServerTitles: () => new Map<string, string>() }));
jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));
let mockAsks: Array<{ status: string; profile: string | null }> = [];
jest.mock('~/hooks/useTenantAsks', () => ({ useTenantAsks: () => ({ asks: mockAsks }) }));
jest.mock('~/hooks/useTenantRunPanel', () => ({
  useConversationRunsIndex: () => ({ data: undefined }),
}));
jest.mock('../ScreenView', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/Chat/Asks/AskStack', () => ({ __esModule: true, default: () => null }));

let mockPhone = false;
jest.mock('@librechat/client', () => ({
  useMediaQuery: (query: string) => (query.includes('max-width') ? mockPhone : false),
  TooltipAnchor: ({ render: node }: { render: React.ReactNode }) => <>{node}</>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
}));

type Listener = (event: unknown) => void;
interface MockStream {
  url: string;
  closed: boolean;
  streamed: boolean;
  emit: (name: string, event: unknown) => void;
}
const mockStreams: MockStream[] = [];
jest.mock('sse.js', () => ({
  SSE: class {
    static CLOSED = 2;
    listeners = new Map<string, Listener[]>();
    closed = false;
    streamed = false;
    url: string;
    constructor(url: string) {
      this.url = url;
      mockStreams.push(this as unknown as MockStream);
    }

    addEventListener(name: string, listener: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }

    stream() {
      this.streamed = true;
    }

    close() {
      this.closed = true;
    }

    emit(name: string, event: unknown) {
      (this.listeners.get(name) ?? []).forEach((listener) => listener(event));
    }
  },
}));
// The streams are the real ones: what a hidden page does to them is the point. Only the pictures' fetch is stubbed.
jest.mock('~/hooks/useBrowserLive', () => ({
  ...jest.requireActual('~/hooks/useBrowserLive'),
  useBrowserPictures: () => new Map<string, string>(),
}));

const CONVO = 'convo-1';
const TAB = 'A'.repeat(32);
const LIVE_PAYLOAD = {
  at: 1000,
  profiles: [
    {
      name: 'browser',
      label: { en: 'Personal' },
      running: true,
      handoff: false,
      handoffProfile: 'personal',
      tabs: [{ id: TAB, title: 'Inbox', url: 'https://mail.example.com/', front: true }],
    },
    {
      name: 'browser-work',
      label: { en: 'Work' },
      running: true,
      handoff: true,
      handoffBy: 'other',
      handoffProfile: 'work',
      tabs: [],
    },
  ],
};
const feedPayload = (handoff: boolean) => ({
  at: 100_000,
  profiles: [
    { name: 'browser', running: true, handoff: false, handoffBy: null, changedAt: null },
    {
      name: 'browser-work',
      running: true,
      handoff,
      handoffBy: handoff ? 'other' : null,
      changedAt: null,
    },
  ],
});

const lastStream = (kind: 'stream' | 'activity') =>
  [...mockStreams]
    .reverse()
    .find((stream) => stream.url.includes(`/browser/${kind}`)) as MockStream;
const send = (kind: 'stream' | 'activity', payload: unknown) =>
  lastStream(kind).emit(kind === 'stream' ? 'state' : 'activity', {
    data: JSON.stringify(payload),
  });

let visibility: 'visible' | 'hidden' = 'visible';
const setVisibility = (next: 'visible' | 'hidden') => {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
};

type Call = { id: string; name: string; server: string };
const assistant = (calls: Call[]): TMessage =>
  ({
    messageId: 'm2',
    conversationId: CONVO,
    parentMessageId: 'm1',
    isCreatedByUser: false,
    content: calls.map((call) => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: call.id,
        name: call.name,
        args: '{}',
        mcpServerName: call.server,
        progress: 0.1,
      },
    })),
  }) as unknown as TMessage;
const navigate: Call = { id: 'call-1', name: 'navigate_page_mcp_browser', server: 'browser' };

let controls: {
  submitting: (value: boolean) => void;
  messages: (list: TMessage[]) => void;
};
/** Every value the slot took, in order: a close and a reopen would show here. */
const panels: Array<string | null> = [];

function Host() {
  const panel = useRecoilValue(store.rightPanel);
  const [intent, setIntent] = useRecoilState(store.rightPanelIntent);
  if (panels[panels.length - 1] !== panel) {
    panels.push(panel);
  }
  return panel === 'browser' ? (
    <BrowserPanelBody intent={intent?.browser} onIntentUsed={() => setIntent(null)} />
  ) : null;
}

function Wiring({ client }: { client: QueryClient }) {
  const setSubmitting = useSetAtom(isSubmittingFamily(0));
  controls = {
    submitting: (value) => setSubmitting(value),
    messages: (list) => client.setQueryData([QueryKeys.messages, CONVO], list),
  };
  return null;
}

function mount() {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { browserPanelEnabled: true });
  client.setQueryData([QueryKeys.messages, CONVO], [assistant([])]);
  const jotai = createStore();
  return render(
    <QueryClientProvider client={client}>
      <RecoilRoot
        initializeState={({ set }) =>
          set(store.conversationByIndex(0), { conversationId: CONVO } as never)
        }
      >
        <JotaiProvider store={jotai}>
          <AuthContext.Provider value={{ token: 'tok' } as never}>
            <ApprovalProvider pendingAction={jotai.get(pendingApprovalActionFamily(CONVO))}>
              <ChatContext.Provider value={{ conversation: { conversationId: CONVO } } as never}>
                <RightPanelProvider>
                  <BrowserLiveProvider>
                    <Wiring client={client} />
                    <ActivitySync />
                    <BrowserPanelAuto />
                    <Host />
                  </BrowserLiveProvider>
                </RightPanelProvider>
              </ChatContext.Provider>
            </ApprovalProvider>
          </AuthContext.Provider>
        </JotaiProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  mockPhone = false;
  mockAsks = [];
  mockStreams.length = 0;
  panels.length = 0;
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const step = (fn: () => void) =>
  act(async () => {
    fn();
    jest.advanceTimersByTime(0);
  });

/** What hiding and showing the page must leave alone: the panel, its content, and no loader in between. */
function expectUnchanged() {
  expect(panels).toEqual([null, 'browser']);
  expect(screen.queryByTestId('browser-live-status')).toBeNull();
  expect(screen.getByRole('tablist')).toBeTruthy();
}

describe('a hidden page changes nothing the person sees (LOR-1157)', () => {
  it('during a turn: capture stops, the panel and its content stay, and the return shows no loader', async () => {
    mount();
    await step(() => send('activity', feedPayload(false)));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    await step(() => send('stream', LIVE_PAYLOAD));
    expectUnchanged();
    expect(screen.getByTestId('browser-live-picture')).toBeTruthy();

    await step(() => setVisibility('hidden'));
    // No capture while nobody looks: both connections are closed.
    expect(lastStream('stream').closed).toBe(true);
    expect(lastStream('activity').closed).toBe(true);
    expectUnchanged();

    const before = mockStreams.length;
    await step(() => setVisibility('visible'));
    expect(mockStreams.length).toBe(before + 2);
    expect(lastStream('stream').closed).toBe(false);
    expectUnchanged();
    await step(() => send('activity', feedPayload(false)));
    await step(() => send('stream', LIVE_PAYLOAD));
    expectUnchanged();
    expect(screen.getByTestId('browser-live-picture')).toBeTruthy();
  });

  it('during a handoff the assistant asked for: the panel the handoff opened stays open and is not reopened', async () => {
    mount();
    await step(() => send('activity', feedPayload(true)));
    await step(() => send('stream', LIVE_PAYLOAD));
    expectUnchanged();

    await step(() => setVisibility('hidden'));
    // Longer than the feed's busy window: the held handoff is still the head's last word.
    await step(() => {
      jest.advanceTimersByTime(20_000);
    });
    expectUnchanged();

    await step(() => setVisibility('visible'));
    expect(panels).toEqual([null, 'browser']);
    expectUnchanged();
    await step(() => send('activity', feedPayload(true)));
    await step(() => send('stream', LIVE_PAYLOAD));
    expectUnchanged();
  });

  it('a handoff that ended while the page was hidden closes the panel once the feed says so', async () => {
    mount();
    await step(() => send('activity', feedPayload(true)));
    await step(() => send('stream', LIVE_PAYLOAD));
    await step(() => setVisibility('hidden'));
    await step(() => setVisibility('visible'));
    expect(panels).toEqual([null, 'browser']);
    await step(() => send('activity', feedPayload(false)));
    expect(panels).toEqual([null, 'browser', null]);
  });
});
