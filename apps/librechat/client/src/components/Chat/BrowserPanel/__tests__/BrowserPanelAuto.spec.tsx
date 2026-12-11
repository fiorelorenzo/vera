import React from 'react';
import { RecoilRoot, useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { Provider as JotaiProvider, createStore, useSetAtom } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { Agents, TMessage } from 'librechat-data-provider';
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
import BrowserStrip from '../BrowserStrip';
import { parseLiveState } from '../liveModel';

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

const mockLiveStream = jest.fn();
type MockFeed = {
  state: { at: number; profiles: unknown[] } | null;
  receivedAt: number;
  status: string;
};
let mockFeed: MockFeed = { state: null, receivedAt: 0, status: 'connecting' };
/** The activity feed as the service sent it just now: `moved` is how long ago each profile's tabs last changed. */
const feedOf = (...profiles: Array<{ name: string; movedMs: number }>): MockFeed => ({
  state: {
    at: 100_000,
    profiles: profiles.map(({ name, movedMs }) => ({
      name,
      running: true,
      handoff: false,
      handoffBy: null,
      changedAt: 100_000 - movedMs,
    })),
  },
  receivedAt: Date.now(),
  status: 'live',
});
jest.mock('~/hooks/useBrowserLive', () => ({
  useBrowserPictures: () => new Map<string, string>(),
  useBrowserLiveStream: (...args: unknown[]) => mockLiveStream(...args),
  useBrowserActivityStream: () => mockFeed,
  useBrowserPanelEnabled: () => true,
}));

const CONVO = 'convo-1';
const TAB = 'A'.repeat(32);
const STATE = parseLiveState({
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
      handoff: false,
      handoffProfile: 'work',
      tabs: [],
    },
  ],
});

type Call = { id: string; name: string; server: string; output?: string };
const assistant = (calls: Call[], text = ''): TMessage =>
  ({
    messageId: 'm2',
    conversationId: CONVO,
    parentMessageId: 'm1',
    isCreatedByUser: false,
    content: [
      ...calls.map((call) => ({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: call.id,
          name: call.name,
          args: '{}',
          mcpServerName: call.server,
          progress: call.output == null ? 0.1 : 1,
          ...(call.output == null ? {} : { output: call.output }),
        },
      })),
      ...(text === '' ? [] : [{ type: ContentTypes.TEXT, text }]),
    ],
  }) as unknown as TMessage;

const approval = (id: string, name: string): Agents.PendingAction =>
  ({
    actionId: 'action-1',
    streamId: 'stream-1',
    conversationId: CONVO,
    createdAt: 1,
    payload: {
      type: 'tool_approval',
      action_requests: [{ tool_call_id: id, name, arguments: {} }],
      review_configs: [{ tool_call_id: id, allowed_decisions: ['approve', 'reject'] }],
    },
  }) as Agents.PendingAction;

interface Controls {
  submitting: (value: boolean) => void;
  messages: (list: TMessage[]) => void;
  pending: (action: Agents.PendingAction | null) => void;
  person: (panel: 'browser' | 'tasks' | null) => void;
}
let controls: Controls;
const readout: {
  panel: string | null;
  auto: unknown;
  intent: { browser?: { profile: string; control: boolean }; stamp: number } | null;
  /** The last intent the head left, which the open panel has used (and dropped) since. */
  lastIntent: { browser?: { profile: string; control: boolean }; stamp: number } | null;
  strip: unknown;
} = { panel: null, auto: null, intent: null, lastIntent: null, strip: null };
let intentSets = 0;

/** What `RightPanelHost` does with the slot: the body of the panel that is open, given the intent the head left. */
function Host() {
  const panel = useRecoilValue(store.rightPanel);
  const auto = useRecoilValue(store.rightPanelAuto);
  const [intent, setIntent] = useRecoilState(store.rightPanelIntent);
  const strip = useRecoilValue(store.browserStrip);
  const lastStamp = React.useRef<number | null>(null);
  Object.assign(readout, { panel, auto, intent, strip });
  if (intent != null && intent.stamp !== lastStamp.current) {
    lastStamp.current = intent.stamp;
    intentSets += 1;
    readout.lastIntent = intent;
  }
  return panel === 'browser' ? (
    <BrowserPanelBody intent={intent?.browser} onIntentUsed={() => setIntent(null)} />
  ) : null;
}

function Wiring({ client, jotai }: { client: QueryClient; jotai: ReturnType<typeof createStore> }) {
  const setSubmitting = useSetAtom(isSubmittingFamily(0));
  const setPanel = useSetRecoilState(store.rightPanel);
  controls = {
    submitting: (value) => setSubmitting(value),
    messages: (list) => client.setQueryData([QueryKeys.messages, CONVO], list),
    pending: (action) => jotai.set(pendingApprovalActionFamily(CONVO), action),
    person: (panel) => setPanel(panel),
  };
  return null;
}

function mount() {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { browserPanelEnabled: true });
  client.setQueryData([QueryKeys.messages, CONVO], [assistant([])]);
  const jotai = createStore();
  const tree = () => (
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
                    <Wiring client={client} jotai={jotai} />
                    <ActivitySync />
                    <BrowserPanelAuto />
                    <BrowserStrip />
                    <Host />
                  </BrowserLiveProvider>
                </RightPanelProvider>
              </ChatContext.Provider>
            </ApprovalProvider>
          </AuthContext.Provider>
        </JotaiProvider>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const view = render(tree());
  /** The feed moved: the provider reads it again on its next render. */
  const refeed = (next: MockFeed) => {
    mockFeed = next;
    view.rerender(tree());
  };
  return { ...view, jotai, client, refeed };
}

const navigate: Call = { id: 'call-1', name: 'navigate_page_mcp_browser', server: 'browser' };
const click: Call = { id: 'call-2', name: 'click_mcp_browser', server: 'browser' };
const done = (call: Call): Call => ({ ...call, output: 'ok' });

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  mockPhone = false;
  mockAsks = [];
  intentSets = 0;
  Object.assign(readout, {
    panel: null,
    auto: null,
    intent: null,
    lastIntent: null,
    strip: null,
  });
  mockFeed = { state: null, receivedAt: 0, status: 'connecting' };
  mockLiveStream.mockReset();
  mockLiveStream.mockImplementation((enabled: boolean) =>
    enabled
      ? { state: STATE, receivedAt: Date.now(), status: 'live' }
      : { state: null, receivedAt: 0, status: 'idle' },
  );
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

/** A step of the replay. The query cache tells its observers from a zero-delay timer, which a fake clock runs only when asked. */
const step = (fn: () => void) =>
  act(async () => {
    fn();
    jest.advanceTimersByTime(0);
  });

describe('the head opens the browser panel when the assistant drives a browser (LOR-985)', () => {
  it("opens once, on the profile of the first call, not as the person's remembered choice, and again for none of the later calls", async () => {
    mount();
    expect(readout.panel).toBeNull();
    await step(() => controls.submitting(true));
    expect(readout.panel).toBeNull();

    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');
    expect(readout.lastIntent?.browser).toMatchObject({ profile: 'browser', control: false });
    expect(readout.auto).toEqual({ restore: null });
    expect(intentSets).toBe(1);
    // The picture's edge says the assistant is acting on this profile.
    expect(screen.getByTestId('browser-live-picture').getAttribute('data-driving')).toBe('true');
    // No badge says so: the light running round the picture's edge does.
    expect(screen.queryByTestId('browser-live-state')).toBeNull();
    expect(
      screen.getByTestId('browser-live-picture').classList.contains('browser-edge-running'),
    ).toBe(true);
    // The person's remembered choice is untouched by what the head did.
    expect(localStorage.getItem('browserPanelExpanded')).toBeNull();

    await step(() => controls.messages([assistant([done(navigate), click])]));
    await step(() => controls.messages([assistant([done(navigate), done(click)], 'Opened it.')]));
    expect(intentSets).toBe(1);
    expect(readout.panel).toBe('browser');
  });

  it('a call to a tool of another connector opens nothing', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() =>
      controls.messages([
        assistant([{ id: 'c', name: 'search_mcp_websearch', server: 'websearch' }]),
      ]),
    );
    expect(readout.panel).toBeNull();
  });

  it('a panel the person closed during the turn stays closed for the rest of it, and the next turn may open it again', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');

    await step(() => controls.person(null));
    expect(readout.panel).toBeNull();
    await step(() => controls.messages([assistant([done(navigate), click])]));
    expect(readout.panel).toBeNull();
    // The approval of a call there does not reopen it either (the button turns amber instead).
    await step(() => controls.pending(approval('call-2', 'click_mcp_browser')));
    expect(readout.panel).toBeNull();
    await step(() => controls.pending(null));

    await step(() => controls.messages([assistant([done(navigate), done(click)], 'Done.')]));
    await step(() => controls.submitting(false));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([{ ...navigate, id: 'call-9' }])]));
    expect(readout.panel).toBe('browser');
  });

  it("on a phone nothing rises: a strip says the browser is in use, and a tap opens the sheet as the person's own", async () => {
    mockPhone = true;
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBeNull();
    const strip = screen.getByTestId('browser-strip');
    expect(strip.getAttribute('data-kind')).toBe('driving');
    // The picture stream is open for the strip: it is the panel in its small form.
    expect(mockLiveStream).toHaveBeenLastCalledWith(true, true, false);

    fireEvent.click(strip);
    expect(readout.panel).toBe('browser');
    expect(readout.auto).toBeNull();
    expect(screen.queryByTestId('browser-strip')).toBeNull();
  });

  it('with the tasks panel open and a task waiting for the person, the browser does not take its slot; with none, it does and gives it back', async () => {
    const first = mount();
    await step(() => controls.person('tasks'));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');
    expect(readout.auto).toEqual({ restore: 'tasks' });
    await step(() => controls.messages([assistant([done(navigate)], 'Done.')]));
    await step(() => controls.submitting(false));
    expect(readout.panel).toBe('tasks');
    first.unmount();

    // A question of no profile is waiting in the tasks panel: the browser stays out of its slot.
    mockAsks = [{ status: 'pending', profile: null }];
    mount();
    await step(() => controls.person('tasks'));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('tasks');
    expect(readout.auto).toBeNull();
  });
});

describe('the head closes what it opened the moment the browser work is over (LOR-986, LOR-1158)', () => {
  it('closes as the turn ends, leaves the remembered choice alone, and draws no countdown', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    await step(() => controls.messages([assistant([done(navigate)], 'Opened it.')]));
    // The turn is still running: the panel stays.
    expect(readout.panel).toBe('browser');
    await step(() => controls.submitting(false));
    expect(readout.panel).toBeNull();
    expect(readout.auto).toBeNull();
    expect(screen.queryByTestId('browser-live-closing')).toBeNull();
    expect(screen.queryByTestId('browser-live-keep-open')).toBeNull();
    expect(localStorage.getItem('browserPanelExpanded')).toBeNull();
  });

  it("the chat's own last move, reported by the feed a second before the turn ended, does not hold the panel", async () => {
    const view = mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');
    await step(() => controls.messages([assistant([done(navigate)], 'Opened it.')]));
    await step(() => view.refeed(feedOf({ name: 'browser', movedMs: 1000 })));
    expect(readout.panel).toBe('browser');
    await step(() => controls.submitting(false));
    expect(readout.panel).toBeNull();
    // The feed keeps saying "busy" for a few seconds: the panel does not come back for it.
    await step(() => view.refeed(feedOf({ name: 'browser', movedMs: 800 })));
    expect(readout.panel).toBeNull();
  });

  it('a profile a worker drives keeps the panel open past the end of the turn, and the panel closes once it settles', async () => {
    const view = mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');
    await step(() => controls.messages([assistant([done(navigate)], 'Opened it.')]));
    // The chat never called the work profile: its moves are another driver's.
    await step(() => view.refeed(feedOf({ name: 'browser-work', movedMs: 500 })));
    await step(() => controls.submitting(false));
    expect(readout.panel).toBe('browser');

    // Six seconds on, with no new move, nothing drives it any more.
    await step(() => {
      jest.advanceTimersByTime(6000);
    });
    expect(readout.panel).toBeNull();
  });

  it('a panel the person opened stays, whatever the turn did', async () => {
    mount();
    await step(() => controls.person('browser'));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    await step(() => controls.messages([assistant([done(navigate)], 'Opened it.')]));
    await step(() => controls.submitting(false));
    expect(readout.auto).toBeNull();
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(readout.panel).toBe('browser');
  });

  it('a pending approval keeps it open however long it waits, and it closes as soon as the answer is in', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([click])]));
    await step(() => controls.pending(approval('call-2', 'click_mcp_browser')));
    expect(readout.panel).toBe('browser');
    // The run is paused on the question: even a turn that reads as ended does not close the panel under it.
    await step(() => controls.submitting(false));
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(readout.panel).toBe('browser');

    await step(() => controls.pending(null));
    await step(() => controls.messages([assistant([done(click)], 'Sent.')]));
    expect(readout.panel).toBeNull();
  });
});

describe('the head brings the panel forward for a question (LOR-987)', () => {
  it('opens it on the profile of a pending browser approval, with the question in view', async () => {
    mount();
    await step(() => controls.submitting(true));
    const action = approval('call-2', 'click_mcp_browser-work');
    await step(() =>
      controls.messages([
        assistant([{ ...click, name: 'click_mcp_browser-work', server: 'browser-work' }]),
      ]),
    );
    await step(() => controls.pending(action));
    expect(readout.panel).toBe('browser');
    expect(screen.getByTestId('browser-live-asks')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Work/, selected: true })).toBeTruthy();
    expect(screen.getByTestId('browser-live-state').textContent).toBe(
      'The assistant is waiting for you',
    );
  });

  it('a person who closed it is not overruled by an approval', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.person('browser'));
    await step(() => controls.person(null));
    await step(() => controls.messages([assistant([click])]));
    await step(() => controls.pending(approval('call-2', 'click_mcp_browser')));
    expect(readout.panel).toBeNull();
  });
});
