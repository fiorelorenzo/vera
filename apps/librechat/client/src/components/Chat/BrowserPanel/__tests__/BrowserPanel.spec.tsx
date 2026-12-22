/* eslint-disable i18next/no-literal-string */
import React, { useState } from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Constants } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import { BrowserLiveContext, BrowserLiveProvider, useBrowserLive } from '../BrowserLiveContext';
import type { BrowserLiveValue } from '../BrowserLiveContext';
import ActivitySync from '~/hooks/Activity/ActivitySync';
import type { RightPanelIntent } from '~/components/RightPanel/rightPanelModel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BrowserPanelBody from '../BrowserPanelBody';
import BrowserPanelToggle from '../BrowserPanelToggle';
import { RightPanelProvider } from '~/components/RightPanel/RightPanelContext';
import { liveSummary, parseLiveState } from '../liveModel';
import type { LiveSelection, LiveState } from '../liveModel';

// Logos have their own tests (`components/Logo`): here none is fetched, so each mark is its letter, and what was asked for is recorded.
const mockLogosAsked: unknown[] = [];
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: (logo: unknown) => {
    if (logo) {
      mockLogosAsked.push(logo);
    }
    return null;
  },
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: (globalThis as { __lang?: string }).__lang ?? 'en' },
  }),
}));
jest.mock('~/hooks/MCP', () => ({ useMCPServerTitles: () => new Map<string, string>() }));
jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

let mockPhone = false;
jest.mock('@librechat/client', () => ({
  useMediaQuery: () => mockPhone,
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  Button: ({
    children,
    variant,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string }) => (
    <button data-variant={variant} {...props}>
      {children}
    </button>
  ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
}));

const mockScreen = jest.fn();
const mockPreload = jest.fn();
jest.mock('../useScreenSession', () => ({ preloadScreenClient: () => mockPreload() }));
jest.mock('../ScreenView', () => ({
  __esModule: true,
  default: ({
    profile,
    label,
    startsBrowser,
    held,
    poster,
    initialFullscreen,
    onKeyboard,
    onRelease,
  }: {
    profile: string;
    label: string;
    startsBrowser?: boolean;
    held?: boolean;
    poster?: string;
    initialFullscreen?: boolean;
    onKeyboard?: (open: boolean) => void;
    onRelease: () => void;
  }) => {
    mockScreen(profile);
    return (
      <div
        data-testid="screen-view"
        data-profile={profile}
        data-label={label}
        data-starts={startsBrowser === true ? 'true' : 'false'}
        data-held={held === true ? 'true' : 'false'}
        data-poster={poster ?? ''}
        data-fullscreen={initialFullscreen === true ? 'true' : 'false'}
      >
        <button type="button" onClick={onRelease}>
          Done
        </button>
        <button type="button" onClick={() => onKeyboard?.(true)}>
          Keyboard up
        </button>
        <button type="button" onClick={() => onKeyboard?.(false)}>
          Keyboard down
        </button>
      </div>
    );
  },
}));
jest.mock('~/components/Chat/Asks/AskStack', () => ({
  __esModule: true,
  default: ({ scope, focusId }: { scope: unknown; focusId?: string | null }) => (
    <div data-testid="ask-stack" data-scope={JSON.stringify(scope)} data-focus={focusId ?? ''} />
  ),
}));

const mockPictures = new Map<string, string>();
const mockLiveStream = jest.fn();
const mockActivityStream = jest.fn();
let mockEnabled = true;
jest.mock('~/hooks/useBrowserLive', () => ({
  useBrowserPictures: () => mockPictures,
  useBrowserLiveStream: (...args: unknown[]) => mockLiveStream(...args),
  useBrowserActivityStream: (...args: unknown[]) => mockActivityStream(...args),
  useBrowserPanelEnabled: () => mockEnabled,
}));

const mockSubmit = jest.fn();
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => {
  const actual = jest.requireActual('~/components/Chat/Messages/Content/ApprovalContext');
  return {
    __esModule: true,
    ...actual,
    useResumeSubmit: () => {
      const { getDecisions } = actual.useApprovalContext();
      return {
        submitToolApproval: (actionId: string) => mockSubmit(actionId, getDecisions(actionId)),
        submitAskAnswer: jest.fn(),
      };
    },
  };
});

const CONVO = String(Constants.NEW_CONVO);
const T1 = 'A'.repeat(32);
const T2 = 'B'.repeat(32);
const T3 = 'C'.repeat(32);
const T4 = 'D'.repeat(32);

const tab = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Tab ${id.slice(0, 1)}`,
  url: `https://site-${id.slice(0, 1).toLowerCase()}.example/page`,
  front: false,
  picture: null,
  withheld: null,
  history: null,
  ...over,
});

/** Three profiles in an order the payload picked, one of them off: nothing in the panel knows these names. */
const RAW = {
  at: 100_000,
  profiles: [
    {
      name: 'browser',
      label: { it: 'Personale', en: 'Personal' },
      running: true,
      handoff: false,
      handoffProfile: 'personal',
      tabs: [
        tab(T1, {
          title: 'Billing · Invoices',
          front: true,
          picture: { at: 88_000 },
          history: {
            current: 1,
            entries: [
              { title: 'Dashboard', url: 'https://site-a.example/' },
              { title: 'Billing', url: 'https://site-a.example/billing' },
              { title: 'Invoice INV-0925', url: 'https://site-a.example/inv' },
            ],
          },
        }),
        tab(T2, { title: 'Mail' }),
        tab(T3, { title: 'Login', withheld: 'password' }),
      ],
    },
    {
      name: 'browser-work',
      label: { it: 'Lavoro', en: 'Work' },
      running: true,
      handoff: true,
      handoffBy: 'other',
      handoffProfile: 'work',
      tabs: [tab(T4, { front: true, title: 'Docs' })],
    },
    {
      name: 'browser-spare',
      label: { it: 'Riserva', en: 'Spare' },
      running: false,
      handoff: false,
      handoffProfile: null,
      tabs: [],
    },
  ],
};
const STATE = parseLiveState(RAW) as LiveState;

function Harness({
  state = STATE,
  activity = null,
  initial = null,
  open = true,
  onSetOpen,
  children,
}: {
  state?: LiveState | null;
  activity?: BrowserLiveValue['activity'];
  initial?: LiveSelection | null;
  open?: boolean;
  onSetOpen?: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const [selection, select] = useState<LiveSelection | null>(initial);
  const value: BrowserLiveValue = {
    state,
    receivedAt: Date.now(),
    status: state == null ? 'connecting' : 'live',
    open,
    setOpen: (next) => onSetOpen?.(next),
    toggle: () => onSetOpen?.(!open),
    selection,
    select,
    reveal: select,
    summary: liveSummary(state),
    activity,
  };
  return <BrowserLiveContext.Provider value={value}>{children}</BrowserLiveContext.Provider>;
}

const action = (
  requests: Array<{ id: string; name: string; args?: Record<string, unknown> }>,
): Agents.PendingAction => ({
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: CONVO,
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: requests.map(({ id, name, args }) => ({
      tool_call_id: id,
      name,
      arguments: args ?? {},
    })),
    review_configs: requests.map(({ id, name }) => ({
      tool_call_id: id,
      action_name: name,
      allowed_decisions: ['approve', 'reject'],
    })),
  },
});

function renderPanel(
  ui: React.ReactNode,
  { pending = null, token = 'tok' }: { pending?: Agents.PendingAction | null; token?: string } = {},
) {
  const jotai = createStore();
  jotai.set(pendingApprovalActionFamily(CONVO), pending);
  return render(
    <RecoilRoot>
      <JotaiProvider store={jotai}>
        <AuthContext.Provider value={{ token } as never}>
          <ApprovalProvider pendingAction={pending}>{ui}</ApprovalProvider>
        </AuthContext.Provider>
      </JotaiProvider>
    </RecoilRoot>,
  );
}

const body = (props: Parameters<typeof Harness>[0] extends infer P ? Partial<P> : never = {}) => (
  <Harness {...props}>
    <BrowserPanelBody />
  </Harness>
);

const originalFetch = global.fetch;
beforeEach(() => {
  (globalThis as { __lang?: string }).__lang = 'it';
  mockPictures.clear();
  mockPhone = false;
  mockEnabled = true;
  mockSubmit.mockReset();
  mockLiveStream.mockReset();
  mockLiveStream.mockReturnValue({ state: null, receivedAt: 0, status: 'connecting' });
  mockActivityStream.mockReset();
  mockActivityStream.mockReturnValue({ state: null, receivedAt: 0, status: 'connecting' });
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
});

describe('the panel: profiles', () => {
  it('draws every profile the stream names, in its order, off ones saying "spento", with the first running one selected', () => {
    renderPanel(body());
    const chips = within(screen.getByRole('tablist', { name: 'Profili del browser' })).getAllByRole(
      'tab',
    );
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Personale · 3',
      'Lavoro · 1',
      'Riserva · spento',
    ]);
    expect(chips.map((chip) => chip.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
    ]);
    expect(chips[2].getAttribute('data-running')).toBe('false');
    expect(within(chips[0]).getByTestId('browser-live-chip-dot').className).toContain(
      'bg-status-success',
    );
    expect(within(chips[2]).getByTestId('browser-live-chip-dot').className).toContain(
      'bg-border-heavy',
    );
    expect(chips[2].getAttribute('aria-label')).toBe('Riserva, spento');
  });

  it('reads in English too, and takes the label of the reader language', () => {
    (globalThis as { __lang?: string }).__lang = 'en';
    renderPanel(body());
    const chips = screen.getAllByRole('tab');
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Personal · 3',
      'Work · 1',
      'Spare · off',
    ]);
  });

  it("selects a profile on click and with the arrow keys, and shows that profile's tabs", () => {
    renderPanel(body());
    fireEvent.click(screen.getByRole('tab', { name: /^Lavoro/ }));
    expect(screen.getByText('Schede di Lavoro')).toBeTruthy();
    expect(within(screen.getByTestId('browser-live-tabs')).getAllByRole('button')).toHaveLength(1);

    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: /^Riserva/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByTestId('browser-live-empty').textContent).toMatch(/spento/);
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'Home' });
    expect(screen.getByRole('tab', { name: /^Personale/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('follows a selection a chat line asked for, else falls back to the first running profile', () => {
    renderPanel(body({ initial: { profile: 'browser-work' } }));
    expect(screen.getByRole('tab', { name: /^Lavoro/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('works with a single profile and says it is waiting while there is no state yet', () => {
    const one = parseLiveState({
      at: 1,
      profiles: [{ name: 'solo', label: {}, running: true, tabs: [] }],
    }) as LiveState;
    const view = renderPanel(body({ state: one }));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab').textContent).toBe('solo · 0');
    view.unmount();

    renderPanel(body({ state: null }));
    expect(screen.getByTestId('browser-live-status').textContent).toBe('In attesa del browser…');
  });
});

describe('the panel: tabs', () => {
  it("lists the selected profile's tabs with title, address and the badge of each", () => {
    renderPanel(body());
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('Billing · Invoices');
    expect(rows[0].textContent).toContain('site-a.example');
    const badges = screen.getAllByTestId('browser-live-badge');
    expect(badges.map((badge) => badge.textContent)).toEqual([
      'In primo piano',
      'ferma',
      'nascosta: password',
    ]);
    expect(badges.map((badge) => badge.getAttribute('data-badge'))).toEqual([
      'front',
      'idle',
      'withheld',
    ]);
  });

  it('names the front tab and never who is driving it, in both languages', () => {
    // The front tab may be driven by Vera, an omp worker or the person: the badge only says it is in front.
    const italian = renderPanel(body());
    const [front] = screen.getAllByTestId('browser-live-badge');
    expect(front.getAttribute('data-badge')).toBe('front');
    expect(front.textContent).toBe('In primo piano');
    italian.unmount();

    Object.assign(globalThis, { __lang: 'en' });
    renderPanel(body());
    const [english] = screen.getAllByTestId('browser-live-badge');
    expect(english.textContent).toBe('In front');
    expect(english.textContent).not.toMatch(/vera/i);
  });

  it('says the reason in English, and names each reason', () => {
    (globalThis as { __lang?: string }).__lang = 'en';
    const reasons = [
      'password',
      'challenge',
      'handoff',
      'unreadable',
      'private',
      'sensitive',
    ] as const;
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: { en: 'P' },
          running: true,
          tabs: reasons.map((reason, i) =>
            tab(String(i).repeat(32).replace(/\d/g, 'E'), { withheld: reason }),
          ),
        },
      ],
    }) as LiveState;
    // The four ids would collide; give each its own.
    state.profiles[0].tabs.forEach((t, i) => {
      t.id = `${'012345'[i]}`.repeat(32);
    });
    renderPanel(body({ state }));
    expect(screen.getAllByTestId('browser-live-badge').map((badge) => badge.textContent)).toEqual([
      'hidden: password',
      'hidden: anti-bot check',
      'hidden: you are in control',
      'hidden: page not readable',
      'hidden: reserved page',
      'hidden: sensitive fields',
    ]);
  });

  it('draws a withheld or denied tab as its site under words of its own, never a title the service did not send, and its steps likewise', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: { it: 'P' },
          running: true,
          pictures: true,
          tabs: [
            tab('E'.repeat(32), {
              title: 'Hidden page',
              url: 'https://vault.example/',
              front: true,
              withheld: 'private',
            }),
            tab('F'.repeat(32), {
              title: 'Shop',
              url: 'https://shop.example/cart',
              history: {
                current: 1,
                entries: [
                  { title: 'Hidden page', url: 'https://bank.example/' },
                  { title: 'Shop', url: 'https://shop.example/cart' },
                ],
              },
            }),
          ],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows[0].textContent).toMatch(/Pagina riservata/);
    expect(rows[0].textContent).toMatch(/vault\.example/);
    expect(rows[0].textContent).not.toMatch(/Hidden page/);
    expect(screen.getByTestId('browser-live-empty').textContent).toBe(
      "L'immagine è nascosta: pagina riservata.",
    );
    fireEvent.click(rows[1]);
    const steps = within(screen.getByTestId('browser-live-history')).getAllByRole('listitem');
    expect(steps[0].textContent).toMatch(/Pagina riservata/);
    expect(steps[0].textContent).not.toMatch(/Hidden page/);
  });

  it('names a blank history step as an empty tab, never as a reserved page', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: { it: 'P' },
          running: true,
          pictures: true,
          tabs: [
            tab('F'.repeat(32), {
              title: 'Shop',
              url: 'https://shop.example/cart',
              front: true,
              history: {
                current: 1,
                entries: [
                  { title: '', url: '' },
                  { title: 'Shop', url: 'https://shop.example/cart' },
                ],
              },
            }),
          ],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    const steps = within(screen.getByTestId('browser-live-history')).getAllByRole('listitem');
    expect(steps[0].textContent).toMatch(/Scheda vuota/);
    expect(steps[0].textContent).not.toMatch(/Pagina riservata/);
  });

  it("says so when the tenant switched a profile's pictures off, while still listing its tabs and history", () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: { it: 'P' },
          running: true,
          pictures: false,
          tabs: [tab('E'.repeat(32), { front: true })],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    expect(screen.getByTestId('browser-live-empty').textContent).toMatch(
      /immagini sono disattivate/,
    );
    expect(within(screen.getByTestId('browser-live-tabs')).getAllByRole('button')).toHaveLength(1);
  });

  it("uses the tab's own picture as its thumbnail and a neutral tile with its first letter when it has none", () => {
    mockPictures.set(T1, 'blob:one');
    renderPanel(body());
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows[0].querySelector('img')?.getAttribute('src')).toBe('blob:one');
    expect(rows[1].querySelector('img')).toBeNull();
    expect(rows[1].textContent?.startsWith('M')).toBe(true);
  });

  it('draws an empty tab as a blank tab, not as a reserved page', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'a',
          label: { it: 'A' },
          running: true,
          tabs: [tab(T1, { title: 'about:blank', url: 'about:blank', front: true })],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    const row = within(screen.getByTestId('browser-live-tabs')).getByRole('button');
    expect(row.textContent).toContain('Scheda vuota');
    expect(row.textContent).not.toMatch(/riservata|nascosta/i);
    expect(screen.getByTestId('browser-live-badge').getAttribute('data-badge')).toBe('front');
    expect(screen.getByTestId('browser-live-empty').textContent).toMatch(/vuota/);
  });

  it('selects a tab on click, marking it current', () => {
    renderPanel(body());
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    fireEvent.click(rows[1]);
    expect(rows[1].getAttribute('aria-current')).toBe('true');
    expect(rows[0].getAttribute('aria-current')).toBeNull();
    // The history is the tab's own: this one has none.
    expect(screen.getByText('Nessuna cronologia per questa scheda.')).toBeTruthy();
  });

  it('opens on the tab a chat line named, by site', () => {
    renderPanel(body({ initial: { profile: 'browser', host: 'site-b.example' } }));
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows[1].getAttribute('aria-current')).toBe('true');
  });
});

describe('the panel: logos', () => {
  it('asks for the logo of each site a tab or a step is on, and of none the panel will not describe: a withheld page, an empty tab, a hidden step', () => {
    mockLogosAsked.length = 0;
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'p',
          label: { it: 'P' },
          running: true,
          pictures: true,
          tabs: [
            tab('E'.repeat(32), {
              title: 'Hidden page',
              url: 'https://vault.example/',
              withheld: 'private',
            }),
            tab('B'.repeat(32), { title: '', url: 'about:blank' }),
            tab('F'.repeat(32), {
              title: 'Shop',
              url: 'https://shop.example/cart',
              front: true,
              history: {
                current: 2,
                entries: [
                  { title: 'Hidden page', url: 'https://bank.example/' },
                  { title: '', url: '' },
                  { title: 'Shop', url: 'https://shop.example/cart' },
                ],
              },
            }),
          ],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    const asked = new Set(mockLogosAsked.map((logo) => JSON.stringify(logo)));
    expect([...asked]).toEqual([
      JSON.stringify({ kind: 'tab-site', profile: 'p', host: 'shop.example' }),
    ]);
    const marks = screen.getAllByTestId('logo');
    expect(marks.every((mark) => mark.dataset.logo === 'letter')).toBe(true);
    // The blank tab and the blank step carry the dashed page, not a letter mark: two tab cards with a logo, one with the icon.
    const tabs = within(screen.getByTestId('browser-live-tabs'));
    expect(tabs.getAllByTestId('logo')).toHaveLength(2);
    expect(tabs.getAllByTestId('browser-blank-icon')).toHaveLength(1);
    const history = within(screen.getByTestId('browser-live-history'));
    expect(history.getAllByTestId('browser-blank-icon')).toHaveLength(1);
    expect(history.getAllByTestId('logo')).toHaveLength(2);
  });

  it('a blank tab shows the dashed page and no letters in its card and in its history step', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'a',
          label: { it: 'A' },
          running: true,
          tabs: [
            tab(T1, {
              title: '',
              url: 'about:blank',
              front: true,
              history: { current: 0, entries: [{ title: '', url: '' }] },
            }),
          ],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    const card = within(screen.getByTestId('browser-live-tabs')).getByRole('button');
    expect(within(card).getByTestId('browser-blank-icon')).toBeTruthy();
    expect(within(card).queryByTestId('logo')).toBeNull();
    const step = within(screen.getByTestId('browser-live-history')).getByRole('listitem');
    expect(within(step).getByTestId('browser-blank-icon')).toBeTruthy();
    expect(within(step).queryByTestId('logo')).toBeNull();
    // No letter mark anywhere in the panel's lists: the placeholder's initial is gone too.
    expect(screen.queryAllByTestId('logo')).toHaveLength(0);
  });

  it('lists the tabs in a wrapping grid carried by the panel scroll, never a row that scrolls sideways', () => {
    const tabs = Array.from({ length: 7 }, (_, index) =>
      tab(String(index).repeat(32), {
        title: `Tab ${index}`,
        url: `https://site${index}.example/`,
        front: index === 0,
      }),
    );
    const state = parseLiveState({
      at: 1,
      profiles: [{ name: 'a', label: { it: 'A' }, running: true, tabs }],
    }) as LiveState;
    renderPanel(body({ state }));
    const list = screen.getByTestId('browser-live-tabs');
    expect(list.className).toContain('grid');
    expect(list.className).toContain('auto-fill');
    expect(list.className).not.toMatch(/overflow-x|snap-x/);
    expect(within(list).getAllByRole('button')).toHaveLength(7);
    // The panel's own vertical scroll holds it.
    expect(screen.getByTestId('browser-live-scroll').contains(list)).toBe(true);
  });
});

describe('the panel: picture and age', () => {
  it("draws the selected tab's picture big, with its age", () => {
    mockPictures.set(T1, 'blob:one');
    renderPanel(body());
    const picture = within(screen.getByTestId('browser-live-picture')).getByRole('img');
    expect(picture.getAttribute('src')).toBe('blob:one');
    expect(screen.getByTestId('browser-live-age').textContent).toBe('12 s fa');
  });

  it('lets the age tick on its own, and counts it in minutes past a minute', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    mockPictures.set(T1, 'blob:one');
    renderPanel(body());
    expect(screen.getByTestId('browser-live-age').textContent).toBe('12 s fa');
    act(() => jest.advanceTimersByTime(3_000));
    expect(screen.getByTestId('browser-live-age').textContent).toBe('15 s fa');
    act(() => jest.advanceTimersByTime(50_000));
    expect(screen.getByTestId('browser-live-age').textContent).toBe('1 min fa');
  });

  it('says why there is no picture: none yet, a withheld one with its reason, or a profile that is off', () => {
    renderPanel(body());
    const rows = () => within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(screen.getByTestId('browser-live-empty').textContent).toMatch(/Ancora nessuna immagine/);
    fireEvent.click(rows()[2]);
    expect(screen.getByTestId('browser-live-empty').textContent).toBe(
      "L'immagine è nascosta: password.",
    );
    fireEvent.click(screen.getByRole('tab', { name: /^Riserva/ }));
    expect(screen.getByTestId('browser-live-empty').textContent).toMatch(/Questo profilo è spento/);
  });

  it("never draws a withheld tab's picture, even if one is held", () => {
    mockPictures.set(T3, 'blob:secret');
    renderPanel(body({ initial: { profile: 'browser', tabId: T3 } }));
    expect(within(screen.getByTestId('browser-live-picture')).queryByRole('img')).toBeNull();
  });
});

describe('the panel: history', () => {
  it('lists the steps in order, the current one marked and the forward ones greyed and italic', () => {
    renderPanel(body());
    const steps = within(screen.getByTestId('browser-live-history')).getAllByRole('listitem');
    expect(steps.map((step) => step.getAttribute('data-step'))).toEqual([
      'past',
      'current',
      'forward',
    ]);
    expect(steps[1].getAttribute('aria-current')).toBe('step');
    expect(steps[1].className).toContain('font-medium');
    expect(steps[2].className).toContain('italic');
    expect(steps[2].className).toContain('text-text-tertiary');
    expect(steps[0].textContent).toContain('Dashboard');
    expect(steps[1].textContent).toContain('passo attuale');
    expect(steps[2].textContent).toContain('avanti');
  });
});

describe('the panel: what a person can do', () => {
  it('offers no back, forward, close-tab or click: only looking and taking control', () => {
    renderPanel(body());
    expect(
      screen.queryByRole('button', { name: /indietro|avanti|back|forward|chiudi|close|clic/i }),
    ).toBeNull();
    const buttons = screen
      .getAllByRole('button')
      .filter(
        (button) =>
          !button.closest('[role="tablist"]') &&
          !button.closest('[data-testid="browser-live-tabs"]'),
      );
    expect(buttons.map((button) => button.textContent)).toEqual(['Prendi il controllo']);
  });

  /** One profile the person's own tap holds, one the assistant holds. */
  const heldState = (by: 'person' | 'other') =>
    parseLiveState({
      at: 1,
      profiles: [
        {
          name: 'browser',
          label: { it: 'Personale' },
          running: true,
          handoff: true,
          handoffBy: by,
          handoffProfile: 'personal',
          tabs: [],
        },
      ],
    }) as LiveState;

  beforeEach(() => mockScreen.mockClear());

  it('takes control in the panel: the screen of the profile (by its host name) replaces the picture, with the label for it to name', () => {
    mockPictures.set(T1, 'blob:one');
    renderPanel(body());
    expect(screen.queryByTestId('screen-view')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('personal');
    // One control message, and it is the screen's: the panel draws none of its own, and the screen is given the label.
    expect(screen.getByTestId('screen-view').getAttribute('data-label')).toBe('Personale');
    expect(screen.queryByTestId('browser-live-control-banner')).toBeNull();
    expect(screen.queryByTestId('browser-live-picture')).toBeNull();
    expect(screen.queryByTestId('browser-live-tabs')).toBeNull();
    // The profiles stay: leaving is one tap away, and nothing else is offered next to the screen.
    expect(screen.getByRole('tablist', { name: 'Profili del browser' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Prendi il controllo' })).toBeNull();
  });

  it('gives the screen the last picture of the chosen tab as it was when control was asked for, and keeps it when the picture goes', () => {
    mockPictures.set(T1, 'blob:one');
    const view = renderPanel(body());
    const again = () =>
      view.rerender(
        <RecoilRoot>
          <JotaiProvider store={createStore()}>
            <AuthContext.Provider value={{ token: 'tok' } as never}>
              <ApprovalProvider pendingAction={null}>{body()}</ApprovalProvider>
            </AuthContext.Provider>
          </JotaiProvider>
        </RecoilRoot>,
      );
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-poster')).toBe('blob:one');
    // The stream withholds the pictures once the handoff opens: the poster is not what the panel holds now.
    mockPictures.clear();
    again();
    expect(screen.getByTestId('screen-view').getAttribute('data-poster')).toBe('blob:one');
    // Handed back: the next take-control starts from the picture of that moment, not this one.
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('screen-view')).toBeNull();
    mockPictures.set(T1, 'blob:two');
    again();
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-poster')).toBe('blob:two');
  });

  it('gives the screen no picture of a page the panel does not show, and asks it to start the handoff unless one is held', () => {
    mockPictures.set(T1, 'blob:one');
    renderPanel(
      body({
        state: parseLiveState({
          at: 1,
          profiles: [
            {
              name: 'browser',
              label: { it: 'Personale' },
              running: true,
              handoff: false,
              handoffProfile: 'personal',
              tabs: [
                tab(T1, {
                  title: 'Bank',
                  front: true,
                  withheld: 'password',
                  picture: { at: 1_000 },
                }),
              ],
            },
          ],
        }) as LiveState,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-poster')).toBe('');
    expect(screen.getByTestId('screen-view').getAttribute('data-held')).toBe('false');
    cleanup();
    renderPanel(body({ state: heldState('person') }));
    expect(screen.getByTestId('screen-view').getAttribute('data-held')).toBe('true');
  });

  it('fetches the screen client when the button is offered, and not when control cannot be taken', () => {
    mockPreload.mockClear();
    renderPanel(body());
    expect(mockPreload).toHaveBeenCalled();
    cleanup();
    mockPreload.mockClear();
    renderPanel(
      body({
        state: parseLiveState({
          at: 1,
          profiles: [
            {
              name: 'browser',
              label: { it: 'Personale' },
              running: true,
              handoffProfile: null,
              tabs: [],
            },
          ],
        }) as LiveState,
      }),
    );
    expect(mockPreload).not.toHaveBeenCalled();
  });

  it("taking control opens the screen in full screen, from the button and from a link's intent; a handoff already the person's own does not", () => {
    renderPanel(body());
    expect(screen.queryByTestId('screen-view')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-fullscreen')).toBe('true');
    cleanup();
    renderPanel(
      <Harness>
        <BrowserPanelBody intent={{ profile: 'personal', control: true, ask: null }} />
      </Harness>,
    );
    expect(screen.getByTestId('screen-view').getAttribute('data-fullscreen')).toBe('true');
    cleanup();
    // The person's own open handoff, shown again after a reload: not forced.
    renderPanel(body({ state: heldState('person') }));
    expect(screen.getByTestId('screen-view').getAttribute('data-fullscreen')).toBe('false');
  });

  it('opens no page and no link: taking control is a state of the panel', () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    global.fetch = jest.fn() as never;
    renderPanel(body());
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).toBeNull();
    // The screen view starts the handoff itself; the panel asks for none.
    expect(global.fetch).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('releasing the screen brings the picture back and says the control was handed back', () => {
    renderPanel(body());
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('screen-view')).toBeNull();
    expect(screen.getByTestId('browser-live-picture')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Controllo restituito.');
  });

  it('follows a link that asked for the screen: ?browser=<profile>&control=1, by the host name or the mount name', () => {
    const used = jest.fn();
    renderPanel(
      <Harness>
        <BrowserPanelBody
          intent={{ profile: 'personal', control: true, ask: null }}
          onIntentUsed={used}
        />
      </Harness>,
    );
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('personal');
    expect(used).toHaveBeenCalledTimes(1);
    cleanup();
    renderPanel(
      <Harness>
        <BrowserPanelBody
          intent={{ profile: 'browser', control: true, ask: null }}
          onIntentUsed={used}
        />
      </Harness>,
    );
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('personal');
  });

  it('a link for a profile selects it; without control it does not mount the screen; one it does not know is dropped', () => {
    const used = jest.fn();
    renderPanel(
      <Harness>
        <BrowserPanelBody
          intent={{ profile: 'work', control: false, ask: 'g-9' }}
          onIntentUsed={used}
        />
      </Harness>,
    );
    expect(screen.getByRole('tab', { name: /^Lavoro/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('screen-view')).toBeNull();
    expect(screen.getByTestId('ask-stack').getAttribute('data-focus')).toBe('g-9');
    cleanup();
    const dropped = jest.fn();
    renderPanel(
      <Harness>
        <BrowserPanelBody
          intent={{ profile: 'nobody', control: true, ask: null }}
          onIntentUsed={dropped}
        />
      </Harness>,
    );
    expect(screen.queryByTestId('screen-view')).toBeNull();
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it('a link that arrives before the first state waits for it', () => {
    const used = jest.fn();
    const { rerender } = renderPanel(
      <Harness state={null}>
        <BrowserPanelBody
          intent={{ profile: 'personal', control: true, ask: null }}
          onIntentUsed={used}
        />
      </Harness>,
    );
    expect(used).not.toHaveBeenCalled();
    rerender(
      <RecoilRoot>
        <JotaiProvider store={createStore()}>
          <AuthContext.Provider value={{ token: 'tok' } as never}>
            <ApprovalProvider pendingAction={null}>
              <Harness state={STATE}>
                <BrowserPanelBody
                  intent={{ profile: 'personal', control: true, ask: null }}
                  onIntentUsed={used}
                />
              </Harness>
            </ApprovalProvider>
          </AuthContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    expect(used).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('screen-view')).toBeTruthy();
  });

  it("shows the person's own handoff as their screen, also after a reload, and lets them leave it", () => {
    renderPanel(body({ state: heldState('person') }));
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('personal');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    // The stream may still say it is held for a poll: the screen does not come back by itself.
    expect(screen.queryByTestId('screen-view')).toBeNull();
  });

  it("takes the screen of a handoff the person's agent, a voice or a run opened: the button is on, says so, and opens it", () => {
    renderPanel(body({ state: heldState('other') }));
    expect(screen.queryByTestId('screen-view')).toBeNull();
    const button = screen.getByRole('button', { name: 'Prendi il controllo' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.getByRole('status').textContent).toBe(
      "Su questo profilo c'è un handoff aperto. Prendendo il controllo si apre il suo schermo.",
    );
    expect(button.getAttribute('aria-describedby')).toBe(screen.getByRole('status').id);
    fireEvent.click(button);
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('personal');
    expect(screen.queryByRole('button', { name: 'Prendi il controllo' })).toBeNull();
  });

  it('offers a profile the assistant or a worker holds the same way, by the host name of that profile', () => {
    renderPanel(body({ initial: { profile: 'browser-work' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('work');
  });

  it('does not take the screen again while the stream still says the handoff it just handed back is open', () => {
    renderPanel(body({ state: heldState('other') }));
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('status').textContent).toBe('Controllo restituito.');
    expect(
      (screen.getByRole('button', { name: 'Prendi il controllo' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('is disabled when the profile cannot be offered, a profile with no host name', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        { name: 'a', label: { it: 'A' }, running: true, handoffProfile: null, tabs: [] },
        { name: 'b', label: { it: 'B' }, running: false, tabs: [] },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    expect(
      (screen.getByRole('button', { name: 'Prendi il controllo' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByRole('status').textContent).toBe(
      'Il controllo di questo profilo non si può offrire.',
    );
    fireEvent.click(screen.getByRole('tab', { name: /^B/ }));
    expect(
      (screen.getByRole('button', { name: 'Prendi il controllo' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('can take control of a profile that is off: it says taking control starts it, and the screen opens in its starting state', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        { name: 'a', label: { it: 'A' }, running: true, handoffProfile: 'a', tabs: [] },
        {
          name: 'e2e-scratch',
          label: { it: 'e2e-scratch' },
          running: false,
          handoffProfile: 'e2e-scratch',
          tabs: [],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state }));
    fireEvent.click(screen.getByRole('tab', { name: /^e2e-scratch/ }));
    const button = screen.getByRole('button', { name: 'Prendi il controllo' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.getByRole('status').textContent).toBe(
      'Questo profilo è spento. Prendendo il controllo si avvia.',
    );
    fireEvent.click(button);
    const view = screen.getByTestId('screen-view');
    expect(view.getAttribute('data-profile')).toBe('e2e-scratch');
    expect(view.getAttribute('data-starts')).toBe('true');
  });

  it('follows a link to a profile made in Settings, which is off: ?browser=<name>&control=1 starts its screen', () => {
    const state = parseLiveState({
      at: 1,
      profiles: [
        { name: 'a', label: { it: 'A' }, running: true, handoffProfile: 'a', tabs: [] },
        {
          name: 'e2e-scratch',
          label: { it: 'e2e-scratch' },
          running: false,
          handoffProfile: 'e2e-scratch',
          tabs: [],
        },
      ],
    }) as LiveState;
    renderPanel(
      <Harness state={state}>
        <BrowserPanelBody intent={{ profile: 'e2e-scratch', control: true, ask: null }} />
      </Harness>,
    );
    expect(screen.getByTestId('screen-view').getAttribute('data-profile')).toBe('e2e-scratch');
    expect(screen.getByRole('tab', { name: /^e2e-scratch/ })).toBeTruthy();
  });

  it('gives the screen the room of the chips while its keyboard is up', () => {
    renderPanel(body());
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(screen.getByRole('tablist', { name: 'Profili del browser' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard up' }));
    expect(screen.queryByRole('tablist', { name: 'Profili del browser' })).toBeNull();
    expect(screen.getByTestId('screen-view')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard down' }));
    expect(screen.getByRole('tablist', { name: 'Profili del browser' })).toBeTruthy();
  });

  it('leaves the screen when another profile is chosen, and never starts one there', () => {
    renderPanel(body());
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(mockScreen).toHaveBeenLastCalledWith('personal');
    fireEvent.click(screen.getByRole('tab', { name: /^Lavoro/ }));
    expect(screen.queryByTestId('screen-view')).toBeNull();
    expect(mockScreen).toHaveBeenCalledTimes(1);
  });

  it('hands the question stack the host profile name of the chosen profile', () => {
    renderPanel(body());
    expect(JSON.parse(screen.getByTestId('ask-stack').getAttribute('data-scope') ?? '')).toEqual({
      profile: 'personal',
    });
    fireEvent.click(screen.getByRole('tab', { name: /^Riserva/ }));
    // A profile the host cannot hand off has no host name: the mount's own name stands in.
    expect(JSON.parse(screen.getByTestId('ask-stack').getAttribute('data-scope') ?? '')).toEqual({
      profile: 'browser-spare',
    });
  });
});

describe('the panel: near live', () => {
  it('names a front frame under three seconds old "Live" and a stale one by its age', () => {
    mockPictures.set(T1, 'blob:one');
    const fresh = parseLiveState({
      ...RAW,
      at: 100_000,
      profiles: [
        {
          ...RAW.profiles[0],
          tabs: [
            { ...RAW.profiles[0].tabs[0], picture: { at: 98_500, rev: 4 } },
            ...RAW.profiles[0].tabs.slice(1),
          ],
        },
      ],
    }) as LiveState;
    renderPanel(body({ state: fresh }));
    const chip = screen.getByTestId('browser-live-age');
    expect(chip.getAttribute('data-live')).toBe('true');
    expect(chip.textContent).toBe('In diretta');
    cleanup();
    renderPanel(body());
    expect(screen.getByTestId('browser-live-age').getAttribute('data-live')).toBe('false');
    expect(screen.getByTestId('browser-live-age').textContent).toBe('12 s fa');
  });

  it('keeps the picture box the shape of the pictures, and the same box for the reason when there is none: nothing jumps', () => {
    mockPictures.set(T1, 'blob:one');
    renderPanel(body());
    const box = screen.getByTestId('browser-live-picture');
    expect(box.style.aspectRatio).toBe(String(16 / 10));
    const img = within(box).getByRole('img');
    Object.defineProperty(img, 'naturalWidth', { value: 1200 });
    Object.defineProperty(img, 'naturalHeight', { value: 600 });
    fireEvent.load(img);
    expect(screen.getByTestId('browser-live-picture').style.aspectRatio).toBe('2');
    // A withheld tab says why inside the same box.
    fireEvent.click(within(screen.getByTestId('browser-live-tabs')).getAllByRole('button')[2]);
    expect(
      within(screen.getByTestId('browser-live-picture')).getByTestId('browser-live-empty'),
    ).toBeTruthy();
    expect(screen.getByTestId('browser-live-picture').style.aspectRatio).toBe('2');
  });

  it('puts the new frame over the old one, which stays under it until the fade is over', async () => {
    mockPictures.set(T1, 'blob:one');
    const view = renderPanel(body());
    const images = () =>
      within(screen.getByTestId('browser-live-picture')).queryAllByRole('img', { hidden: true });
    expect(images().map((img) => img.getAttribute('src'))).toEqual(['blob:one']);
    mockPictures.set(T1, 'blob:two');
    view.rerender(
      <RecoilRoot>
        <JotaiProvider store={createStore()}>
          <AuthContext.Provider value={{ token: 'tok' } as never}>
            <ApprovalProvider pendingAction={null}>{body()}</ApprovalProvider>
          </AuthContext.Provider>
        </JotaiProvider>
      </RecoilRoot>,
    );
    await waitFor(() =>
      expect(images().map((img) => img.getAttribute('src'))).toEqual(['blob:one', 'blob:two']),
    );
    await waitFor(
      () => expect(images().map((img) => img.getAttribute('src'))).toEqual(['blob:two']),
      {
        timeout: 2000,
      },
    );
  });

  it('shows the loader while there is no state yet, and the reason when the service does not answer', () => {
    renderPanel(body({ state: null }));
    expect(screen.getByTestId('loading')).toBeTruthy();
    expect(screen.getByTestId('browser-live-status').textContent).toMatch(/In attesa del browser/);
  });
});

describe('the panel: the question a profile waits on', () => {
  const click = action([{ id: 'call-1', name: 'click_mcp_browser-work', args: {} }]);

  it('shows the confirmation on the profile that asked, and only there, with the red No and the solid Yes', () => {
    renderPanel(body(), { pending: click });
    // The selected profile is the first one; the question is the second's.
    expect(screen.queryByTestId('browser-live-asks')).toBeNull();
    const waiting = screen.getByRole('tab', { name: /^Lavoro/ });
    expect(within(waiting).getByTestId('browser-live-chip-dot').className).toContain(
      'bg-status-warning',
    );

    fireEvent.click(waiting);
    const band = within(screen.getByTestId('browser-live-asks'));
    expect(band.getByRole('button', { name: 'Sì, fai clic' }).getAttribute('data-variant')).toBe(
      'submit',
    );
    expect(band.getByRole('button', { name: 'No, lascia stare' }).className).toContain(
      'border-border-destructive',
    );
  });

  it('answers through the same handler as the chat: one decision per call, one submit', () => {
    renderPanel(body({ initial: { profile: 'browser-work' } }), { pending: click });
    fireEvent.click(screen.getByRole('button', { name: 'Sì, fai clic' }));
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit).toHaveBeenCalledWith('action-1', [
      { tool_call_id: 'call-1', decision: 'approve' },
    ]);
  });

  it('points to the review panel instead of answering when the action holds a call that is not a browser one', () => {
    renderPanel(body({ initial: { profile: 'browser-work' } }), {
      pending: action([
        { id: 'call-1', name: 'click_mcp_browser-work' },
        { id: 'call-2', name: 'search_mcp_other' },
      ]),
    });
    expect(screen.queryByRole('button', { name: 'Sì, fai clic' })).toBeNull();
    expect(screen.getByTestId('browser-card-panel-pointer')).toBeTruthy();
  });
});

describe('the header toggle', () => {
  const place = (state: LiveState | null, props: Partial<Parameters<typeof Harness>[0]> = {}) =>
    renderPanel(
      <Harness state={state} {...props}>
        <BrowserPanelToggle />
      </Harness>,
    );

  it('shows a green dot and the number of tabs of the running profiles', () => {
    place(STATE);
    const button = screen.getByRole('button', { name: 'Browser, 4 schede aperte' });
    expect(button.textContent).toBe('Browser · 4');
    expect(screen.getByTestId('browser-live-dot').getAttribute('data-live')).toBe('true');
    expect(screen.getByTestId('browser-live-dot').className).toContain('bg-status-success');
  });

  it('shows a grey dot and no count when nothing runs', () => {
    place(parseLiveState({ at: 1, profiles: [{ name: 'a', running: false, tabs: [] }] }));
    const button = screen.getByRole('button', { name: 'Browser, niente in corso' });
    expect(button.textContent).toBe('Browser');
    expect(screen.getByTestId('browser-live-dot').className).toContain('bg-border-heavy');
  });

  it('makes no status claim while it does not know: no dot, no "niente in corso"', () => {
    place(null);
    const button = screen.getByRole('button', { name: 'Browser' });
    expect(button.textContent).toBe('Browser');
    expect(screen.queryByTestId('browser-live-dot')).toBeNull();
  });

  it('says one tab in the singular, and in English', () => {
    (globalThis as { __lang?: string }).__lang = 'en';
    place(parseLiveState({ at: 1, profiles: [{ name: 'a', running: true, tabs: [tab(T1)] }] }));
    expect(screen.getByRole('button', { name: 'Browser, 1 open tab' })).toBeTruthy();
  });

  it('toggles the panel, reporting whether it is open and what it controls', () => {
    const onSetOpen = jest.fn();
    place(STATE, { open: false, onSetOpen });
    const button = screen.getByRole('button');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBeNull();
    fireEvent.click(button);
    expect(onSetOpen).toHaveBeenCalledWith(true);
  });

  it('points at the panel while it is open, and at a dialog on a phone', () => {
    mockPhone = true;
    renderPanel(
      <RightPanelProvider>
        <Harness state={STATE} open>
          <BrowserPanelToggle />
        </Harness>
      </RightPanelProvider>,
    );
    const button = screen.getByRole('button');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe('browser-live-panel');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
  });

  it.each([
    ['a phone, closed', true, false],
    ['a phone, open', true, true],
    ['a desktop, closed', false, false],
    ['a desktop, open', false, true],
  ])('draws the browser icon on %s', (_name, phone, open) => {
    mockPhone = phone;
    const { container } = renderPanel(
      <RightPanelProvider>
        <Harness state={STATE} open={open}>
          <BrowserPanelToggle />
        </Harness>
      </RightPanelProvider>,
    );
    expect(container.querySelectorAll('svg.lucide')).toHaveLength(1);
    expect(container.querySelector('svg.lucide-globe')).not.toBeNull();
  });

  it('draws nothing where there is no live browser', () => {
    renderPanel(<BrowserPanelToggle />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the provider', () => {
  const Probe = () => {
    const live = useBrowserLive();
    return (
      <div>
        <span data-testid="has">{live == null ? 'none' : 'live'}</span>
        <span data-testid="open">{String(live?.open)}</span>
        <span data-testid="count">{live?.summary.tabs}</span>
        <button type="button" onClick={() => live?.toggle()}>
          toggle
        </button>
        <button type="button" onClick={() => live?.reveal({ profile: 'browser-work' })}>
          reveal
        </button>
        <span data-testid="selected">{live?.selection?.profile ?? ''}</span>
      </div>
    );
  };

  it('provides nothing, and opens no stream, where the deployment has no live browser', () => {
    mockEnabled = false;
    renderPanel(
      <BrowserLiveProvider>
        <Probe />
      </BrowserLiveProvider>,
    );
    expect(screen.getByTestId('has').textContent).toBe('none');
    expect(mockLiveStream).not.toHaveBeenCalled();
  });

  it('connects nothing while the panel is closed, opens the stream with pictures while it is open, and keeps the open state', () => {
    mockLiveStream.mockReturnValue({ state: STATE, receivedAt: 1, status: 'live' });
    const view = renderPanel(
      <BrowserLiveProvider>
        <Probe />
      </BrowserLiveProvider>,
    );
    expect(screen.getByTestId('has').textContent).toBe('live');
    expect(screen.getByTestId('count').textContent).toBe('4');
    expect(screen.getByTestId('open').textContent).toBe('false');
    expect(mockLiveStream).toHaveBeenLastCalledWith(false, true, false);

    fireEvent.click(screen.getByText('toggle'));
    expect(screen.getByTestId('open').textContent).toBe('true');
    expect(mockLiveStream).toHaveBeenLastCalledWith(true, true, false);
    expect(localStorage.getItem('browserPanelExpanded')).toBe('true');

    // A fresh mount reads it back, as the left navigation does.
    view.unmount();
    renderPanel(
      <BrowserLiveProvider>
        <Probe />
      </BrowserLiveProvider>,
    );
    expect(screen.getByTestId('open').textContent).toBe('true');
  });

  it('reveal chooses a profile and opens the panel', () => {
    mockLiveStream.mockReturnValue({ state: STATE, receivedAt: 1, status: 'live' });
    renderPanel(
      <BrowserLiveProvider>
        <Probe />
      </BrowserLiveProvider>,
    );
    fireEvent.click(screen.getByText('reveal'));
    expect(screen.getByTestId('selected').textContent).toBe('browser-work');
    expect(screen.getByTestId('open').textContent).toBe('true');
  });
});

describe('the panel: two profiles held at once', () => {
  const TWO = parseLiveState({
    at: 1,
    profiles: [
      ['browser', 'Personale', 'personal'],
      ['browser-work', 'Lavoro', 'work'],
    ].map(([name, label, host]) => ({
      name,
      label: { it: label, en: label },
      running: true,
      handoff: true,
      handoffBy: 'other',
      handoffProfile: host,
      tabs: [],
    })),
  }) as LiveState;
  const activity = {
    at: 1,
    receivedAt: 0,
    profiles: TWO.profiles.map(({ name, running, handoff, handoffBy }) => ({
      name,
      running,
      handoff,
      handoffBy,
      changedAt: null,
    })),
  };
  const client = new QueryClient();
  const panel = (intent?: NonNullable<RightPanelIntent['browser']>) => (
    <QueryClientProvider client={client}>
      <Harness state={TWO} activity={activity}>
        <ActivitySync />
        <BrowserPanelBody intent={intent} />
      </Harness>
    </QueryClientProvider>
  );
  const chip = (name: RegExp) => screen.getByRole('tab', { name });
  const shown = () => screen.getByTestId('screen-view').getAttribute('data-profile');

  function driveFirst() {
    const view = renderPanel(panel());
    fireEvent.click(screen.getByRole('button', { name: 'Prendi il controllo' }));
    expect(shown()).toBe('personal');
    const arrive = (intent: NonNullable<RightPanelIntent['browser']>) =>
      view.rerender(
        <RecoilRoot>
          <JotaiProvider store={createStore()}>
            <AuthContext.Provider value={{ token: 'tok' } as never}>
              <ApprovalProvider pendingAction={null}>{panel(intent)}</ApprovalProvider>
            </AuthContext.Provider>
          </JotaiProvider>
        </RecoilRoot>,
      );
    return arrive;
  }

  it('marks both chips and names the waiting one in a banner while the other is driven', () => {
    driveFirst();
    expect(chip(/Personale.*/).getAttribute('data-waiting')).toBe('true');
    expect(chip(/Lavoro.*/).getAttribute('data-waiting')).toBe('true');
    const banner = screen.getByTestId('browser-live-waiting');
    expect(banner.textContent).toContain('Lavoro');
    expect(banner.textContent).not.toContain('Personale');
  });

  it('never switches the driven screen by itself; a tapped push opens the other, and the first is there on the way back', () => {
    const arrive = driveFirst();
    arrive({ profile: 'work', control: true, ask: null, auto: true });
    expect(shown()).toBe('personal');
    arrive({ profile: 'work', control: true, ask: null });
    expect(shown()).toBe('work');
    fireEvent.click(chip(/Personale.*/));
    expect(shown()).toBe('personal');
  });

  it('ends a handoff from the panel without opening its screen', async () => {
    const fetchMock = jest.fn(
      async () => ({ ok: true, json: async () => ({ closed: false }) }) as Response,
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPanel(panel());
    fireEvent.click(screen.getByRole('button', { name: "Chiudi l'handoff" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tenant/screen/personal/done',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    // A refusal answers 200 too, and is said.
    await screen.findByText('Non è stato possibile chiudere l\'handoff.');
  });

  it('opens the profile a tapped push names even when nothing was chosen and another screen is on show', () => {
    const mine = {
      ...TWO,
      profiles: TWO.profiles.map((p, i) => (i === 0 ? { ...p, handoffBy: 'person' as const } : p)),
    };
    renderPanel(
      <QueryClientProvider client={client}>
        <Harness state={mine} activity={activity}>
          <BrowserPanelBody intent={{ profile: 'work', control: true, ask: null }} />
        </Harness>
      </QueryClientProvider>,
    );
    expect(shown()).toBe('work');
  });

  it('forgets a screen whose handoff ended while it was away, so going back starts none', () => {
    const view = renderPanel(panel());
    const draw = (state: LiveState, intent?: NonNullable<RightPanelIntent['browser']>) =>
      view.rerender(
        <RecoilRoot>
          <JotaiProvider store={createStore()}>
            <AuthContext.Provider value={{ token: 'tok' } as never}>
              <ApprovalProvider pendingAction={null}>
                <QueryClientProvider client={client}>
                  <Harness state={state} activity={activity}>
                    <BrowserPanelBody intent={intent} />
                  </Harness>
                </QueryClientProvider>
              </ApprovalProvider>
            </AuthContext.Provider>
          </JotaiProvider>
        </RecoilRoot>,
      );
    draw(TWO, { profile: 'personal', control: true, ask: null });
    draw(TWO, { profile: 'work', control: true, ask: null });
    expect(shown()).toBe('work');
    draw({
      ...TWO,
      profiles: TWO.profiles.map((p, i) =>
        i === 0 ? { ...p, handoff: false, handoffBy: null } : p,
      ),
    });
    fireEvent.click(chip(/Personale.*/));
    expect(screen.queryByTestId('screen-view')).toBeNull();
  });
});
