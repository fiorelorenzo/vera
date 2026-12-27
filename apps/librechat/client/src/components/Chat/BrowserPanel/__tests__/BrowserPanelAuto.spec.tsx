import React from 'react';
import { RecoilRoot, useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { Provider as JotaiProvider, createStore, useSetAtom } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { Agents, TMessage } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { ChatContext } from '~/Providers/ChatContext';
import {
  activeSubagentPanel,
  isSubmittingFamily,
  pendingApprovalActionFamily,
  reduceSubagentProgress,
  submissionStartFamily,
  subagentProgressByToolCallId,
  subagentProgressKey,
} from '@librechat/chat/react';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { RightPanelProvider } from '~/components/RightPanel/RightPanelContext';
import ActivitySync from '~/hooks/Activity/ActivitySync';
import store from '~/store';
import { BrowserLiveProvider } from '../BrowserLiveContext';
import BrowserPanelAuto from '../BrowserPanelAuto';
import BrowserPanelBody from '../BrowserPanelBody';
import BrowserStrip from '../BrowserStrip';
import { StepAnnouncer } from '../StepLine';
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

type Call = { id: string; name: string; server?: string; output?: string; args?: string };
const assistant = (calls: Call[], text = '', request = 'm1'): TMessage =>
  ({
    messageId: 'm2',
    conversationId: CONVO,
    parentMessageId: request,
    isCreatedByUser: false,
    content: [
      ...calls.map((call) => ({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: call.id,
          name: call.name,
          args: call.args ?? '{}',
          ...(call.server == null ? {} : { mcpServerName: call.server }),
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
  /** A send starts a generation now; `false` ends it. */
  submitting: (value: boolean) => void;
  /** A reloaded page attaches to the generation that started at `startedAt`. */
  resume: (startedAt: number) => void;
  /** The person goes to another chat (or the new one takes its id). */
  conversation: (conversationId: string) => void;
  messages: (list: TMessage[], conversationId?: string) => void;
  pending: (action: Agents.PendingAction | null) => void;
  person: (panel: 'browser' | 'questions' | null) => void;
  /** The stream folds a helper's own updates for the subagent call at `index` of the response. */
  helper: (callId: string, index: number, calls: Array<{ id: string; name: string }>) => void;
  /** The person opens a subagent's thread in the slot, or leaves it. */
  reading: (on: boolean) => void;
}
let controls: Controls;
const readout: {
  panel: string | null;
  auto: unknown;
  intent: { browser?: { profile: string; control: boolean }; stamp: number } | null;
  /** The last intent the head left, which the open panel has used (and dropped) since. */
  lastIntent: { browser?: { profile: string; control: boolean }; stamp: number } | null;
  strip: unknown;
} = { panel: null, auto: false, intent: null, lastIntent: null, strip: null };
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
  const setConversation = useSetRecoilState(store.conversationByIndex(0));
  controls = {
    submitting: (value) => {
      if (value) {
        jest.advanceTimersByTime(1000);
        jotai.set(submissionStartFamily(0), Date.now());
      }
      setSubmitting(value);
    },
    resume: (startedAt) => {
      jotai.set(submissionStartFamily(0), startedAt);
      setSubmitting(true);
    },
    conversation: (conversationId) => setConversation({ conversationId } as never),
    messages: (list, conversationId = CONVO) =>
      client.setQueryData([QueryKeys.messages, conversationId], list),
    pending: (action) => jotai.set(pendingApprovalActionFamily(CONVO), action),
    person: (panel) => setPanel(panel),
    reading: (on) =>
      jotai.set(activeSubagentPanel, on ? ({ host: 'conversation' } as never) : null),
    helper: (callId, index, calls) =>
      jotai.set(subagentProgressByToolCallId(subagentProgressKey('m2', callId, index)), (prev) =>
        reduceSubagentProgress(
          prev,
          calls.map((call) => ({
            runId: 'run-1',
            subagentRunId: callId,
            subagentType: 'browser_helper',
            subagentAgentId: 'agent_helper',
            phase: 'run_step' as const,
            timestamp: '2026-01-01T00:00:00Z',
            data: {
              id: `step-${call.id}`,
              stepDetails: { type: 'tool_calls', tool_calls: [{ ...call, args: '{}' }] },
            },
          })),
          'parent',
          true,
        ),
      ),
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
                    <StepAnnouncer />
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
  sessionStorage.clear();
  mockPhone = false;
  mockAsks = [];
  intentSets = 0;
  Object.assign(readout, {
    panel: null,
    auto: false,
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

describe('the head opens the browser panel when the assistant drives a browser', () => {
  it("opens once, on the profile of the first call, not as the person's remembered choice, and again for none of the later calls", async () => {
    mount();
    expect(readout.panel).toBeNull();
    await step(() => controls.submitting(true));
    expect(readout.panel).toBeNull();

    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('browser');
    expect(readout.lastIntent?.browser).toMatchObject({ profile: 'browser', control: false });
    expect(readout.auto).toBe(true);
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

  it('leaves the slot to the questions the person is answering', async () => {
    mount();
    await step(() => controls.person('questions'));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(readout.panel).toBe('questions');
    await step(() => controls.pending(approval('call-2', 'click_mcp_browser')));
    expect(readout.panel).toBe('questions');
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
    expect(readout.auto).toBe(false);
    expect(screen.queryByTestId('browser-strip')).toBeNull();
  });
});

describe('the head closes what it opened the moment the browser work is over', () => {
  it('closes as the turn ends, leaves the remembered choice alone, and draws no countdown', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    await step(() => controls.messages([assistant([done(navigate)], 'Opened it.')]));
    // The turn is still running: the panel stays.
    expect(readout.panel).toBe('browser');
    await step(() => controls.submitting(false));
    expect(readout.panel).toBeNull();
    expect(readout.auto).toBe(false);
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
    expect(readout.auto).toBe(false);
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

describe('the head brings the panel forward for a question', () => {
  it('does not open for a pending browser approval: the yes is asked in the chat', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.pending(approval('call-2', 'click_mcp_browser-work')));
    await step(() =>
      controls.messages([
        assistant([{ ...click, name: 'click_mcp_browser-work', server: 'browser-work' }]),
      ]),
    );
    expect(readout.panel).toBeNull();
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

describe('the step under way is said in words, with no subject', () => {
  const fill: Call = {
    id: 'call-3',
    name: 'fill_mcp_browser',
    server: 'browser',
    args: '{"uid":"7_41","value":"hunter2-secret","url":"https://bank.example/pay?id=9"}',
  };
  const helper: Call = { id: 'sub-1', name: 'subagent' };
  const line = () => screen.getByTestId('browser-live-step').textContent;

  it('says the kind of step under the picture, with a still dot, and nothing of the page', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([fill])]));
    expect(line()).toBe('Filling in a field');
    expect(screen.getByTestId('browser-live-step').innerHTML).not.toMatch(
      /hunter2|bank\.example|7_41/,
    );
    expect(
      within(screen.getByTestId('browser-live-step')).getByTestId('browser-still-dot'),
    ).toBeTruthy();
    // The loading mark is for loading: nothing moves where the assistant drives.
    expect(document.querySelector('[class*="animate-mark-draw"]')).toBeNull();
  });

  it('keeps the last step between two calls, and drops it when the turn ends', async () => {
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(line()).toBe('Opening a page');
    await step(() => controls.messages([assistant([done(navigate)])]));
    expect(line()).toBe('Opening a page');
    await step(() => controls.submitting(false));
    // The head closed what it opened; a panel the person opens now has nothing under way to say.
    await step(() => controls.person('browser'));
    expect(line()).toBe('');
  });

  it('says in the strip the step a helper takes, and keeps the name of the strip stable', async () => {
    mockPhone = true;
    mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    const strip = screen.getByTestId('browser-strip');
    const name = strip.getAttribute('aria-label');
    expect(strip.textContent).toContain('Opening a page');
    await step(() => controls.messages([assistant([done(navigate), helper])]));
    await step(() => controls.helper('sub-1', 1, [{ id: 'h1', name: 'fill_form_mcp_browser' }]));
    expect(strip.textContent).toContain('Filling in a form');
    expect(strip.getAttribute('aria-label')).toBe(name);
    expect(strip.querySelector('[aria-live], [role="status"]')).toBeNull();
    expect(strip.querySelector('[class*="animate-mark-draw"]')).toBeNull();
  });

  it('gives each of two driven profiles its own step', async () => {
    mount();
    await step(() => controls.person('browser'));
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([helper, { ...helper, id: 'sub-2' }])]));
    await step(() => controls.helper('sub-1', 0, [{ id: 'h1', name: 'click_mcp_browser' }]));
    await step(() =>
      controls.helper('sub-2', 1, [{ id: 'h2', name: 'take_snapshot_mcp_browser-work' }]),
    );
    expect(line()).toBe('Clicking on the page');
    fireEvent.click(screen.getByRole('tab', { name: /Work/ }));
    expect(line()).toBe('Reading the page');
  });

  it('says only that a browser is in use where nothing of the chat is on it', async () => {
    const view = mount();
    await step(() => controls.person('browser'));
    await step(() => view.refeed(feedOf({ name: 'browser', movedMs: 100 })));
    expect(line()).toBe('In use now');
    expect(screen.getByTestId('browser-step-announcer').textContent).toBe('');
  });

  it('says once a turn that the voice started, in a region that was there before its words', async () => {
    mount();
    const region = screen.getByTestId('browser-step-announcer');
    expect(region.textContent).toBe('');
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    expect(region.textContent).toBe('Working in the browser');
    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(region.textContent ?? ''));
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    await step(() => controls.messages([assistant([done(navigate), click])]));
    fireEvent.click(screen.getByRole('tab', { name: /Work/ }));
    await step(() => controls.messages([assistant([done(navigate), done(click)], 'Done.')]));
    await step(() => controls.messages([assistant([done(navigate), done(click), fill])]));
    expect(said).toEqual([]);
    expect(screen.getByTestId('browser-step-announcer')).toBe(region);
    observer.disconnect();
    await step(() => controls.submitting(false));
    expect(region.textContent).toBe('');
  });

  it('turns the strip back to the step once a handoff is given back', async () => {
    mockPhone = true;
    const view = mount();
    const held = feedOf({ name: 'browser', movedMs: 100 });
    Object.assign(held.state!.profiles[0] as object, { handoff: true, handoffBy: 'other' });
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([navigate])]));
    await step(() => view.refeed(held));
    const strip = screen.getByTestId('browser-strip');
    expect(strip.getAttribute('data-kind')).toBe('attention');
    await step(() => view.refeed(feedOf({ name: 'browser', movedMs: 100 })));
    expect(strip.getAttribute('data-kind')).toBe('driving');
    expect(strip.textContent).toContain('Opening a page');
  });
});

describe("a helper's browser call moves the head like the voice's own", () => {
  const helper: Call = { id: 'sub-1', name: 'subagent' };
  const on = (tool: string, id = 'h1') => [{ id, name: `${tool}_mcp_browser-work` }];
  /** A turn in which the voice has handed the work to a helper that drives the work profile. */
  const delegate = async (request = 'm1') => {
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([helper], '', request)]));
    await step(() => controls.helper('sub-1', 0, on('click')));
  };
  const end = async () => {
    await step(() => controls.messages([assistant([done(helper)], 'Done.')]));
    await step(() => controls.submitting(false));
  };

  it("opens the panel on the helper's profile and closes it as the turn ends", async () => {
    mount();
    await delegate();
    expect(readout.panel).toBe('browser');
    expect(readout.auto).toBe(true);
    expect(readout.lastIntent?.browser).toMatchObject({ profile: 'browser-work', control: false });
    await end();
    expect(readout.panel).toBeNull();
  });

  it('stays closed for the rest of the turn once the person closed it, and opens in the next', async () => {
    mount();
    await delegate();
    expect(readout.panel).toBe('browser');
    await step(() => controls.person(null));
    await step(() => controls.helper('sub-1', 0, on('fill', 'h2')));
    expect(readout.panel).toBeNull();
    await end();
    await delegate('m3');
    expect(readout.panel).toBe('browser');
  });

  /** A reloaded page: the generation is the one that started at `startedAt`, and the helper's next call is streamed. */
  const reload = async (startedAt: number, conversationId = 'convo-1') => {
    const view = mount();
    await step(() => controls.conversation(conversationId));
    await step(() => controls.resume(startedAt));
    await step(() => controls.messages([assistant([helper])], conversationId));
    await step(() => controls.helper('sub-1', 0, on('click')));
    return view;
  };
  /** The turn of a helper in any chat. */
  const drive = async (conversationId: string) => {
    await step(() => controls.messages([assistant([helper])], conversationId));
    await step(() => controls.helper('sub-1', 0, on('click')));
  };
  /** The person presses the browser button off. */
  const close = async () => {
    jest.advanceTimersByTime(1000);
    await step(() => controls.person(null));
  };

  it('stays closed when the page is reloaded in the same turn', async () => {
    const first = mount();
    await delegate();
    const startedAt = Date.now();
    expect(readout.panel).toBe('browser');
    await close();
    first.unmount();
    await reload(startedAt);
    expect(readout.panel).toBeNull();
  });

  it('opens again for a later generation of the same request after a reload', async () => {
    const first = mount();
    await delegate();
    await close();
    first.unmount();
    // The run ended while the page was away; the person regenerates the answer.
    mount();
    await delegate();
    expect(readout.panel).toBe('browser');
  });

  it('opens in a second chat whose turn has the same number', async () => {
    mount();
    await delegate();
    await end();
    expect(readout.panel).toBeNull();
    await step(() => controls.conversation('convo-2'));
    await step(() => controls.submitting(true));
    await drive('convo-2');
    expect(readout.panel).toBe('browser');
  });

  it('keeps each of two running chats closed or open on its own', async () => {
    const first = mount();
    await delegate();
    const startedAt = Date.now();
    await close();
    await step(() => controls.conversation('convo-2'));
    await drive('convo-2');
    expect(readout.panel).toBe('browser');
    await close();
    await step(() => controls.conversation('convo-1'));
    expect(readout.panel).toBeNull();
    await step(() => controls.conversation('convo-2'));
    expect(readout.panel).toBeNull();
    first.unmount();
    await reload(startedAt);
    expect(readout.panel).toBeNull();
  });

  it('opens once for a new chat that takes its id in the middle of its first turn', async () => {
    mount();
    await step(() => controls.conversation('new'));
    await step(() => controls.submitting(true));
    await drive('new');
    expect(intentSets).toBe(1);
    jest.advanceTimersByTime(1000);
    await step(() => controls.messages([assistant([helper])], 'convo-9'));
    await step(() => controls.conversation('convo-9'));
    expect(readout.panel).toBe('browser');
    expect(intentSets).toBe(1);
  });

  it('keeps the close of a new chat once it has its id, and after a reload', async () => {
    const first = mount();
    await step(() => controls.conversation('new'));
    await step(() => controls.submitting(true));
    const startedAt = Date.now();
    await drive('new');
    await close();
    await step(() => controls.messages([assistant([helper])], 'convo-9'));
    await step(() => controls.conversation('convo-9'));
    expect(readout.panel).toBeNull();
    first.unmount();
    await reload(startedAt, 'convo-9');
    expect(readout.panel).toBeNull();
  });

  it('never closes a panel the person opened', async () => {
    mount();
    await step(() => controls.person('browser'));
    await delegate();
    expect(readout.lastIntent?.browser).toMatchObject({ profile: 'browser-work' });
    expect(readout.auto).toBe(false);
    await end();
    expect(readout.panel).toBe('browser');
  });

  it("leaves the slot to a subagent's thread, and opens in a later turn once it is left", async () => {
    mount();
    await step(() => controls.reading(true));
    await delegate();
    expect(readout.panel).toBeNull();
    expect(intentSets).toBe(0);
    await end();
    await step(() => controls.reading(false));
    await delegate('m3');
    expect(readout.panel).toBe('browser');
  });

  it('raises the strip on a phone, never the sheet, and takes it down at the end', async () => {
    mockPhone = true;
    mount();
    await delegate();
    expect(readout.panel).toBeNull();
    expect(readout.strip).toEqual({ profile: 'browser-work' });
    await end();
    expect(screen.queryByTestId('browser-strip')).toBeNull();
    expect(readout.strip).toBeNull();
  });

  it('opens nothing for a profile something else moves, and then only on the one its helper calls', async () => {
    const view = mount();
    await step(() => controls.submitting(true));
    await step(() => controls.messages([assistant([helper])]));
    await step(() => view.refeed(feedOf({ name: 'browser', movedMs: 100 })));
    expect(readout.panel).toBeNull();
    await step(() => controls.helper('sub-1', 0, on('click')));
    expect(readout.lastIntent?.browser).toMatchObject({ profile: 'browser-work' });
    expect(intentSets).toBe(1);
  });
});
