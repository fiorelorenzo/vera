import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import PublishedArtifactsView from '../PublishedArtifactsView';
import { resetArtifactThumbCache } from '../ArtifactThumb';
import type { PublishedArtifact, PublishedArtifactList, PublishedArtifactTicket } from '../types';
import { ThemeContext } from '@librechat/client';
import store from '~/store';

/** The real strings of both locales, with named values filled in the way i18next does. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { id: 'u-owner' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
      const plural = `${key}_${values?.count === 1 ? 'one' : 'other'}`;
      return (table[key] ?? table[plural] ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
/* An installation without teams, which is every one today. */
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => undefined,
  useTeamPeople: () => new Map(),
}));
jest.mock('~/hooks/Input', () => ({ useDebounce: (value: string) => value }));
/** The share dialog's guest invitation reads the head's startup configuration: here the person may invite none, unless a test says so. */
let mockStartup: Record<string, unknown> = {};
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: mockStartup }) }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
  useMediaQuery: () => false,
  Spinner: () => <span role="progressbar" />,
  OGDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  OGDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  OGDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  OGDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  OGDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ThemeContext: require('react').createContext({ resolvedMode: 'light' }),
}));

const mockList = jest.fn();
const mockTicket = jest.fn();
const mockAnswers = jest.fn();
const mockShare = jest.fn((..._args: unknown[]): unknown => ({ data: undefined, isError: false }));
const mockSave = jest.fn((..._args: unknown[]): unknown => ({
  mutateAsync: jest.fn(),
  isLoading: false,
  isError: false,
}));
const mockPublish = jest.fn((..._args: unknown[]): unknown => ({
  mutateAsync: jest.fn(),
  isLoading: false,
  isError: false,
}));
const mockPeople = jest.fn((..._args: unknown[]): unknown => ({
  data: undefined,
  isSuccess: false,
}));
const mockDelete = jest.fn((..._args: unknown[]): unknown => ({
  mutate: jest.fn(),
  isLoading: false,
  isError: false,
}));
jest.mock('../usePublishedArtifacts', () => ({
  useDeleteArtifact: (...args: unknown[]) => mockDelete(...args),
  useArtifactShare: (...args: unknown[]) => mockShare(...args),
  useShareArtifact: (...args: unknown[]) => mockSave(...args),
  usePublicLink: (...args: unknown[]) => mockPublish(...args),
  useArtifactPeople: (...args: unknown[]) => mockPeople(...args),
  usePublishedArtifacts: (...args: unknown[]) => mockList(...args),
  usePublishedArtifactTicket: (...args: unknown[]) => mockTicket(...args),
  useArtifactAnswers: (...args: unknown[]) => mockAnswers(...args),
}));
const mockRequestGet = jest.fn();
const mockRequestPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequestGet(...args),
    post: (...args: unknown[]) => mockRequestPost(...args),
    getResponse: jest.fn(async () => ({
      status: 200,
      headers: { 'content-type': 'image/png' },
      data: new ArrayBuffer(8),
    })),
  },
}));

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-19T12:00:00Z');
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

const artifact = (over: Partial<PublishedArtifact>): PublishedArtifact => ({
  slug: 'vera-browser-panel',
  title: 'Pannello browser: elenco prima o pagina prima',
  project: 'vera',
  question: 'Which one?',
  by: 'omp',
  createdAt: iso(0),
  seen: false,
  hasThumb: false,
  role: 'owner',
  answered: 0,
  total: 0,
  optionalAnswered: 0,
  optionalTotal: 0,
  complete: false,
  allAnswered: false,
  ...over,
});

const list = (items: PublishedArtifact[]): PublishedArtifactList => ({
  items,
  count: items.length,
  retentionDays: 14,
  noticeDays: 10,
});

const query = (over: Record<string, unknown> = {}) => ({
  data: list([]),
  isLoading: false,
  isError: false,
  error: null,
  refetch: jest.fn(),
  ...over,
});

const ticket = (over: Partial<PublishedArtifactTicket> = {}): PublishedArtifactTicket => ({
  ...artifact({}),
  questions: [],
  path: '/api/artifacts/view/vera-browser-panel.1792400000000.sig/',
  ticketExpiresAt: NOW + DAY,
  ...over,
});

function renderAt(url: string, lang = 'en-US') {
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/artifacts" element={<PublishedArtifactsView />} />
            <Route path="/artifacts/:slug" element={<PublishedArtifactsView />} />
          </Routes>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const view = render(tree());
  /** What the queries answer changed: the same page, drawn over it. */
  return { ...view, again: () => view.rerender(tree()) };
}

describe('the artifacts list', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    mockList.mockReset();
    mockTicket.mockReset();
    resetArtifactThumbCache();
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:thumb';
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
  });
  afterEach(() => jest.useRealTimers());

  it('lists each open artifact with title, project and date, linking to its page, with the count in the header', () => {
    mockList.mockReturnValue(
      query({
        data: list([
          artifact({}),
          artifact({
            slug: 'sazio-abbonamenti',
            title: 'Schermata abbonamenti di sazio',
            project: 'sazio',
            createdAt: iso(3),
            by: '',
          }),
        ]),
      }),
    );
    renderAt('/artifacts');

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Artifacts');
    expect(screen.getByTestId('artifacts-open-label').textContent).toBe('2 open');
    const rows = screen.getByTestId('artifact-list').querySelectorAll('li');
    expect(rows).toHaveLength(2);
    const first = within(rows[0]);
    expect(first.getByText('Pannello browser: elenco prima o pagina prima')).toBeTruthy();
    expect(first.getByRole('link').getAttribute('href')).toBe('/artifacts/vera-browser-panel');
    expect(rows[0].textContent).toContain('vera');
    expect(rows[0].textContent).toContain('by omp');
    expect(rows[1].textContent).not.toContain('by ');
  });

  it('marks an artifact new until it has been opened, whatever its age, and shows its date in the plain colour before the last days', () => {
    mockList.mockReturnValue(
      query({
        data: list([
          artifact({}),
          artifact({ slug: 'nine-days', createdAt: iso(9) }),
          artifact({ slug: 'opened-today', seen: true }),
        ]),
      }),
    );
    renderAt('/artifacts');

    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).queryByTestId('artifact-new')).not.toBeNull();
    expect(within(rows[1]).queryByTestId('artifact-new')).not.toBeNull();
    expect(within(rows[2]).queryByTestId('artifact-new')).toBeNull();
    expect(screen.getAllByTestId('artifact-new')).toHaveLength(2);
    const expiry = screen.getAllByTestId('artifact-expiry');
    expect(expiry).toHaveLength(3);
    expect(expiry[0].className).not.toContain('text-status-warning');
    expect(expiry[1].className).not.toContain('text-status-warning');
  });

  it('shows "Expires on <date>" from the day of publication, amber in the last days, in the viewer’s language', () => {
    const expires = (days: number) => new Date(NOW + days * DAY).toISOString();
    mockList.mockReturnValue(
      query({
        data: list([
          artifact({ slug: 'fresh', expiresAt: expires(14) }),
          artifact({ slug: 'four', expiresAt: expires(4) }),
          artifact({ slug: 'one', expiresAt: expires(1) }),
        ]),
      }),
    );
    const { unmount } = renderAt('/artifacts', 'en-US');
    const [fresh, four, one] = screen.getAllByTestId('artifact-expiry');
    expect(fresh.textContent).toBe('Expires on Nov 2');
    expect(fresh.className).not.toContain('text-status-warning');
    expect(four.textContent).toBe('Expires on Oct 23');
    expect(four.className).toContain('text-status-warning');
    expect(one.className).toContain('text-status-warning');
    unmount();

    renderAt('/artifacts', 'it-IT');
    expect(screen.getAllByTestId('artifact-expiry')[0].textContent).toBe('Scade il 2 nov');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Artefatti');
  });

  it('shows nothing about expiry for an artifact that never expires', () => {
    mockList.mockReturnValue(
      query({ data: list([artifact({ createdAt: iso(13), expiresAt: null })]) }),
    );
    renderAt('/artifacts');
    expect(screen.queryByTestId('artifact-expiry')).toBeNull();
  });

  it('uses the deployment’s days for an artifact with no date of its own: no amber at day 10 when the notice starts at 21', () => {
    mockList.mockReturnValue(
      query({
        data: { ...list([artifact({ createdAt: iso(10) })]), retentionDays: 30, noticeDays: 21 },
      }),
    );
    renderAt('/artifacts');
    expect(screen.getByTestId('artifact-expiry').className).not.toContain('text-status-warning');
  });

  it('offers the delete button on the owner’s rows only', () => {
    mockList.mockReturnValue(
      query({
        data: list([artifact({ slug: 'mine' }), artifact({ slug: 'theirs', role: 'reader' })]),
      }),
    );
    renderAt('/artifacts');
    expect(screen.queryByTestId('artifact-delete-mine')).not.toBeNull();
    expect(screen.queryByTestId('artifact-delete-theirs')).toBeNull();
  });

  it('draws a thumbnail only for an artifact that has one', async () => {
    mockList.mockReturnValue(
      query({
        data: list([artifact({ hasThumb: true }), artifact({ slug: 'no-thumb', hasThumb: false })]),
      }),
    );
    renderAt('/artifacts');
    await screen.findByRole('img', { hidden: true });
    expect(screen.getAllByTestId('artifact-thumb')).toHaveLength(2);
    expect(document.querySelectorAll('img')).toHaveLength(1);
  });

  it('has an empty state, a loading state and an error with a retry', () => {
    mockList.mockReturnValue(query());
    const empty = renderAt('/artifacts');
    expect(screen.getByText('No artifact is open')).toBeTruthy();
    empty.unmount();

    mockList.mockReturnValue(query({ data: undefined, isLoading: true }));
    const loading = renderAt('/artifacts');
    expect(screen.getByTestId('loading').getAttribute('aria-busy')).toBe('true');
    loading.unmount();

    const refetch = jest.fn();
    mockList.mockReturnValue(
      query({ data: undefined, isError: true, error: new Error('x'), refetch }),
    );
    renderAt('/artifacts');
    expect(screen.getByRole('alert').textContent).toContain('Could not load the artifacts');
    screen.getByRole('button', { name: 'Try again' }).click();
    expect(refetch).toHaveBeenCalled();
  });

  it('says so, with no retry, when the deployment has no artifacts', () => {
    mockList.mockReturnValue(
      query({
        data: undefined,
        isError: true,
        error: { response: { data: { code: 'ARTIFACTS_NOT_CONFIGURED' } } },
      }),
    );
    renderAt('/artifacts');
    expect(screen.getByRole('alert').textContent).toContain('no artifacts to show');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('one artifact, full screen', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockTicket.mockReset();
  });

  it('is a frame of the shell, under a bar with the way back, title, project, date and the way to its own tab', () => {
    mockTicket.mockReturnValue({
      data: ticket(),
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    renderAt('/artifacts/vera-browser-panel');

    const frame = screen.getByTestId('artifact-frame') as HTMLIFrameElement;
    /** The shell is the route's own script-free document; the agent's page is sandboxed inside it, by the route. */
    expect(frame.hasAttribute('sandbox')).toBe(false);
    expect(frame.getAttribute('src')).toBe(`${ticket().path}?theme=light`);
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(screen.getByTestId('artifact-title').textContent).toBe(
      'Pannello browser: elenco prima o pagina prima',
    );
    expect(screen.getByTestId('artifact-back').getAttribute('href')).toBe('/artifacts');
    const open = screen.getByTestId('artifact-open-tab');
    expect(open.getAttribute('href')).toBe(ticket().path);
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    expect(open.getAttribute('aria-label')).toBe('Open in a new tab');
    expect(screen.getByTestId('artifact-meta').textContent).toContain('vera');
    expect(mockTicket).toHaveBeenCalledWith('vera-browser-panel');
  });

  it('frames the shell in the head’s own theme and opens it in a tab with no theme, which follows the system', () => {
    mockTicket.mockReturnValue({
      data: ticket(),
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    (globalThis as { __lang?: string }).__lang = 'en';
    const { rerender } = render(
      <ThemeContext.Provider value={{ resolvedMode: 'dark' } as never}>
        <RecoilRoot>
          <MemoryRouter initialEntries={['/artifacts/vera-browser-panel']}>
            <Routes>
              <Route path="/artifacts/:slug" element={<PublishedArtifactsView />} />
            </Routes>
          </MemoryRouter>
        </RecoilRoot>
      </ThemeContext.Provider>,
    );
    const frame = screen.getByTestId('artifact-frame') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe(`${ticket().path}?theme=dark`);
    expect(screen.getByTestId('artifact-open-tab').getAttribute('href')).toBe(ticket().path);
    /** The head's theme changing gives the frame a new address, so it reloads in the new theme. */
    rerender(
      <ThemeContext.Provider value={{ resolvedMode: 'light' } as never}>
        <RecoilRoot>
          <MemoryRouter initialEntries={['/artifacts/vera-browser-panel']}>
            <Routes>
              <Route path="/artifacts/:slug" element={<PublishedArtifactsView />} />
            </Routes>
          </MemoryRouter>
        </RecoilRoot>
      </ThemeContext.Provider>,
    );
    expect(screen.getByTestId('artifact-frame').getAttribute('src')).toBe(
      `${ticket().path}?theme=light`,
    );
  });

  it('words the controls in Italian', () => {
    mockTicket.mockReturnValue({
      data: ticket(),
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    renderAt('/artifacts/vera-browser-panel', 'it-IT');
    expect(screen.getByTestId('artifact-open-tab').getAttribute('aria-label')).toBe(
      'Apri in una nuova scheda',
    );
    expect(screen.getByTestId('artifact-back').getAttribute('aria-label')).toBe(
      'Torna agli artefatti',
    );
  });

  it('shows no frame while the ticket is being fetched and none when it is refused', () => {
    mockTicket.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    const loading = renderAt('/artifacts/x-slug');
    expect(screen.queryByTestId('artifact-frame')).toBeNull();
    expect(screen.queryByTestId('artifact-open-tab')).toBeNull();
    loading.unmount();

    mockTicket.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 404 } },
      refetch: jest.fn(),
    });
    renderAt('/artifacts/x-slug');
    expect(screen.queryByTestId('artifact-frame')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('This artifact is closed');
    for (const link of screen.getAllByRole('link', { name: 'Back to the artifacts' })) {
      expect(link.getAttribute('href')).toBe('/artifacts');
    }
  });

  it('offers a retry, not the closed message, for a server error', () => {
    const refetch = jest.fn();
    mockTicket.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 500 } },
      refetch,
    });
    renderAt('/artifacts/x-slug');
    expect(screen.getByRole('alert').textContent).toContain('Could not load the artifacts');
    screen.getByRole('button', { name: 'Try again' }).click();
    expect(refetch).toHaveBeenCalled();
  });
});

describe('an artifact that asks questions', () => {
  const CONVERSATION = 'c0ffee00-1111-4222-8333-444455556666';
  const asked = (over: Partial<PublishedArtifactTicket> = {}) =>
    ticket({
      answered: 1,
      total: 2,
      conversationId: CONVERSATION,
      questions: [
        {
          id: 'layout',
          text: 'Which layout?',
          kind: 'choice',
          options: ['list first', 'page first'],
          answer: { value: 'page first', at: '2026-10-19T09:00:00Z' },
        },
        { id: 'why', text: 'Anything else?', kind: 'open' },
      ],
      ...over,
    });
  const answered = (over: Partial<PublishedArtifactTicket> = {}) =>
    asked({
      answered: 2,
      complete: true,
      allAnswered: true,
      questions: [
        {
          id: 'layout',
          text: 'Which layout?',
          kind: 'choice',
          options: ['list first', 'page first'],
          answer: { value: 'page first', at: '2026-10-19T09:00:00Z' },
        },
        {
          id: 'why',
          text: 'Anything else?',
          kind: 'open',
          answer: { value: 'keep both', at: '2026-10-19T09:01:00Z' },
        },
      ],
      ...over,
    });
  const give = jest.fn();
  const resend = jest.fn();

  const open = (data: PublishedArtifactTicket, lang = 'en-US') => {
    mockTicket.mockReturnValue({
      data,
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    return renderAt('/artifacts/vera-browser-panel', lang);
  };

  beforeEach(() => {
    mockList.mockReset();
    mockTicket.mockReset();
    give.mockReset();
    resend.mockReset();
    mockAnswers.mockReturnValue({
      answer: { mutate: give, isLoading: false, isError: false },
      resend: { mutate: resend, isLoading: false, isError: false },
    });
  });

  it('shows "1 of 2 answered" in the list, "2 of 2" when done, and nothing for an artifact that asks none', () => {
    mockList.mockReturnValue(
      query({
        data: list([
          artifact({ slug: 'half-done', answered: 1, total: 2 }),
          artifact({ slug: 'all-done', answered: 2, total: 2, complete: true }),
          artifact({ slug: 'caption-only' }),
        ]),
      }),
    );
    const { unmount } = renderAt('/artifacts');
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).getByTestId('artifact-answers').textContent).toBe('1 of 2 answered');
    expect(within(rows[1]).getByTestId('artifact-answers').textContent).toBe('2 of 2 answered');
    expect(within(rows[1]).getByTestId('artifact-answers').className).toContain(
      'text-status-success',
    );
    expect(within(rows[0]).getByTestId('artifact-answers').className).not.toContain(
      'text-status-success',
    );
    expect(within(rows[2]).queryByTestId('artifact-answers')).toBeNull();
    unmount();
    renderAt('/artifacts', 'it-IT');
    expect(screen.getAllByTestId('artifact-answers')[0].textContent).toBe('1 di 2 con risposta');
  });

  it('draws no card and no pill for an artifact that asks none', () => {
    open(ticket());
    expect(screen.queryByTestId('artifact-questions')).toBeNull();
    expect(screen.queryByTestId('artifact-questions-toggle')).toBeNull();
  });

  it('floats the card over the visible corner, outside what scrolls, so it stays put while the page moves', () => {
    open(asked());
    const scroll = screen.getByTestId('artifact-scroll');
    const card = screen.getByTestId('artifact-questions');
    expect(scroll.contains(screen.getByTestId('artifact-frame'))).toBe(true);
    expect(scroll.contains(card)).toBe(false);
    expect(scroll.parentElement?.contains(card)).toBe(true);
    expect(card.className).toContain('absolute');
  });

  it('fills the height until the page says how tall it is, then grows to it and lets the page scroll', () => {
    open(ticket());
    const frame = screen.getByTestId('artifact-frame') as HTMLIFrameElement;
    expect(frame.className).toContain('h-full');
    expect(frame.style.height).toBe('');
    /** The shell's one child, as the route serves it: the only window whose height counts. */
    const shellDoc = frame.contentDocument as Document;
    /** jsdom loads no `src`, so the shell document is empty: give it a root and the one child frame. */
    const root = shellDoc.documentElement ?? shellDoc.appendChild(shellDoc.createElement('html'));
    root.appendChild(shellDoc.createElement('iframe'));
    const page = frame.contentWindow?.frames[0] as Window;
    const say = (source: Window, data: unknown) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source }));
      });
    /** Another window (here the shell itself) cannot size the frame, nor can a message that is not a height. */
    say(frame.contentWindow as Window, { artifactFrame: 'height', height: 5000 });
    say(page, { artifactFrame: 'height', height: 'tall' });
    say(page, { artifactFrame: 'height', height: -1 });
    expect(frame.style.height).toBe('');
    say(page, { artifactFrame: 'height', height: 2400 });
    expect(frame.style.height).toBe('2400px');
    expect(frame.className).not.toContain('h-full');
    /** A page that keeps growing stops at the cap. */
    say(page, { artifactFrame: 'height', height: 10_000_000 });
    expect(frame.style.height).toBe('100000px');
  });

  it('is open by default while a required question is unanswered, and the pill closes and reopens it', () => {
    open(asked());
    const toggle = screen.getByTestId('artifact-questions-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe(
      document.getElementById(toggle.getAttribute('aria-controls') ?? '')?.id,
    );
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('artifact-answered').textContent).toBe('1 of 2 answered');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('collapses on Escape from inside the card and gives the focus to the pill', () => {
    open(asked());
    const field = screen.getByTestId('artifact-input-why');
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape' });
    const toggle = screen.getByTestId('artifact-questions-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
  });

  it('is collapsed by default once everything is answered, posted, or the person is a reader', () => {
    const { unmount } = open(answered());
    expect(screen.getByTestId('artifact-questions-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    );
    unmount();
    const posted = open(answered({ postedAt: '2026-10-19T09:02:00Z' }));
    expect(screen.getByTestId('artifact-questions-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    );
    posted.unmount();
    open(asked({ role: 'reader' }));
    expect(screen.getByTestId('artifact-questions-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('stays open for optional answers ready to send, and shows only the title when nothing is required', () => {
    const { unmount } = open(
      asked({
        total: 1,
        complete: true,
        allAnswered: false,
        questions: [{ id: 'why', text: 'Anything else?', kind: 'open', optional: true }],
      }),
    );
    expect(screen.getByTestId('artifact-questions-toggle').getAttribute('aria-expanded')).toBe(
      'true',
    );
    unmount();
    open(
      asked({
        total: 0,
        answered: 0,
        complete: true,
        questions: [{ id: 'why', text: 'Anything else?', kind: 'open', optional: true }],
      }),
    );
    expect(screen.getByTestId('artifact-questions-toggle').textContent).toBe('Questions');
  });

  it('lists the questions under the page with the count, the chosen option pressed, and records a pick', () => {
    open(asked());
    expect(screen.getByTestId('artifact-answered').textContent).toBe('1 of 2 answered');
    const question = within(screen.getByTestId('artifact-question-layout'));
    const [list, page] = question.getAllByRole('button');
    expect(list.getAttribute('aria-pressed')).toBe('false');
    expect(page.getAttribute('aria-pressed')).toBe('true');
    list.click();
    expect(give).toHaveBeenCalledWith({ layout: 'list first' }, expect.anything());
    page.click();
    expect(give).toHaveBeenCalledTimes(1);
  });

  it('records an open answer when it is saved, and not an empty or unchanged one', () => {
    open(asked());
    const save = screen.getByTestId('artifact-save-why') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('artifact-input-why'), {
      target: { value: '  keep both  ' },
    });
    expect(save.disabled).toBe(false);
    save.click();
    expect(give).toHaveBeenCalledWith({ why: 'keep both' }, expect.anything());
  });

  it('says the answers are in the conversation, and locks them, once they were posted', () => {
    open(answered({ postedAt: '2026-10-19T09:02:00Z' }));
    expect(screen.getByTestId('artifact-answered').textContent).toBe('2 of 2 answered');
    expect(screen.getByTestId('artifact-outcome-sent').textContent).toContain(
      'Answers saved. They are in the conversation',
    );
    expect(screen.getByTestId('artifact-open-chat').getAttribute('href')).toBe(
      `/c/${CONVERSATION}`,
    );
    expect(screen.queryByTestId('artifact-resend')).toBeNull();
    for (const button of within(screen.getByTestId('artifact-question-layout')).getAllByRole(
      'button',
      { hidden: true },
    )) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByTestId('artifact-input-why') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('offers a retry and the answers as a message when the post did not go through', () => {
    open(answered());
    expect(screen.getByTestId('artifact-outcome-unsent')).toBeTruthy();
    screen.getByTestId('artifact-resend').click();
    expect(resend).toHaveBeenCalled();
    const href = screen.getByTestId('artifact-open-message').getAttribute('href') ?? '';
    expect(href.startsWith(`/c/${CONVERSATION}?prompt=`)).toBe(true);
    const prompt = decodeURIComponent(href.split('?prompt=')[1]);
    expect(prompt).toBe(
      'My answers to "Pannello browser: elenco prima o pagina prima" (vera-browser-panel):\n\n1. Which layout?\n\u2192 page first\n2. Anything else?\n\u2192 keep both',
    );
  });

  it('offers the message in a new conversation when the artifact names none, in Italian too', () => {
    open(answered({ conversationId: undefined }), 'it-IT');
    expect(screen.getByTestId('artifact-outcome-none').textContent).toContain(
      'non è stato pubblicato da una conversazione',
    );
    expect(screen.queryByTestId('artifact-resend')).toBeNull();
    const href = screen.getByTestId('artifact-open-message').getAttribute('href') ?? '';
    expect(href.startsWith('/c/new?prompt=')).toBe(true);
    expect(decodeURIComponent(href)).toContain('Le mie risposte a');
  });

  describe('with an optional question', () => {
    const optionalAsked = (over: Partial<PublishedArtifactTicket> = {}) =>
      asked({
        answered: 1,
        total: 1,
        optionalTotal: 1,
        complete: true,
        allAnswered: false,
        questions: [
          {
            id: 'layout',
            text: 'Which layout?',
            kind: 'choice',
            options: ['list first', 'page first'],
            answer: { value: 'page first', at: '2026-10-19T09:00:00Z' },
          },
          { id: 'why', text: 'Anything else?', kind: 'open', optional: true },
        ],
        ...over,
      });

    it('marks the optional question, counts the required ones only, and offers to send what is there', () => {
      open(optionalAsked());
      expect(screen.getByTestId('artifact-optional-why').textContent).toBe('optional');
      expect(screen.queryByTestId('artifact-optional-layout')).toBeNull();
      expect(screen.getByTestId('artifact-answered').textContent).toBe('1 of 1 answered');
      expect(screen.getByTestId('artifact-outcome-partial')).toBeTruthy();
      screen.getByTestId('artifact-resend').click();
      expect(resend).toHaveBeenCalled();
      expect(screen.getByTestId('artifact-resend').textContent).toBe('Send answers');
    });

    it('shows no send button before the required ones are in, once every one is answered, or once posted', () => {
      const { unmount } = open(
        optionalAsked({
          answered: 0,
          complete: false,
          questions: [
            { id: 'layout', text: 'Which layout?', kind: 'open' },
            { id: 'why', text: 'More?', kind: 'open', optional: true },
          ],
        }),
      );
      expect(screen.queryByTestId('artifact-resend')).toBeNull();
      unmount();
      const second = open(optionalAsked({ allAnswered: true }));
      expect(screen.queryByTestId('artifact-outcome-partial')).toBeNull();
      second.unmount();
      open(optionalAsked({ postedAt: '2026-10-19T10:00:00Z' }));
      expect(screen.queryByTestId('artifact-resend')).toBeNull();
      expect(screen.getByTestId('artifact-outcome-sent')).toBeTruthy();
    });

    it('shows no counter for an artifact with only optional questions, and none in the list', () => {
      open(optionalAsked({ answered: 0, total: 0, complete: true }));
      expect(screen.queryByTestId('artifact-answered')).toBeNull();
    });

    it('gives a reader no button', () => {
      open(optionalAsked({ role: 'reader' }));
      expect(screen.getByTestId('artifact-optional-why')).toBeTruthy();
      expect(screen.queryByTestId('artifact-resend')).toBeNull();
      expect(screen.queryByTestId('artifact-outcome-partial')).toBeNull();
    });
  });
});

describe('an artifact shared with the person who opens it', () => {
  const asked = (over: Partial<PublishedArtifactTicket> = {}) =>
    ticket({
      role: 'reader',
      answered: 1,
      total: 2,
      questions: [
        {
          id: 'layout',
          text: 'Which layout?',
          kind: 'choice',
          options: ['list first', 'page first'],
          answer: { value: 'page first', at: '2026-10-19T09:00:00Z' },
        },
        { id: 'why', text: 'Anything else?', kind: 'open' },
      ],
      ...over,
    });
  const open = (data: PublishedArtifactTicket, lang = 'en-US') => {
    mockTicket.mockReturnValue({
      data,
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    return renderAt('/artifacts/vera-browser-panel', lang);
  };

  beforeEach(() => {
    mockList.mockReset();
    mockTicket.mockReset();
    mockAnswers.mockReturnValue({
      answer: { mutate: jest.fn(), isLoading: false, isError: false },
      resend: { mutate: jest.fn(), isLoading: false, isError: false },
    });
  });

  it('says it is read only, offers no way to share it, and draws the questions with their answers as text and no control', () => {
    open(asked());
    expect(screen.getByTestId('artifact-read-only').textContent).toBe('Read only');
    expect(screen.queryByTestId('audience-button')).toBeNull();
    expect(screen.getByTestId('artifact-read-only-note').textContent).toContain(
      'only the person it belongs to answers',
    );
    expect(screen.getByTestId('artifact-readonly-layout').textContent).toBe('page first');
    expect(screen.getByTestId('artifact-readonly-why').textContent).toBe('Not answered yet');
    expect(screen.getByTestId('artifact-answered').textContent).toBe('1 of 2 answered');
    expect(screen.queryByTestId('artifact-option-layout')).toBeNull();
    expect(screen.queryByTestId('artifact-input-why')).toBeNull();
    expect(screen.queryByTestId('artifact-save-why')).toBeNull();
  });

  it('shows nothing to send on when every question is answered, only the answers', () => {
    open(
      asked({
        answered: 2,
        complete: true,
        postedAt: '2026-10-19T10:00:00Z',
        questions: [
          {
            id: 'why',
            text: 'Anything else?',
            kind: 'open',
            answer: { value: 'keep both', at: '2026-10-19T09:01:00Z' },
          },
        ],
      }),
    );
    expect(screen.getByTestId('artifact-readonly-why').textContent).toBe('keep both');
    expect(screen.queryByTestId('artifact-outcome-sent')).toBeNull();
    expect(screen.queryByTestId('artifact-resend')).toBeNull();
    expect(screen.queryByTestId('artifact-open-chat')).toBeNull();
  });

  it('marks a shared row in the list, for the reader and for the owner', () => {
    mockList.mockReturnValue(
      query({
        data: list([
          artifact({ slug: 'theirs-one', role: 'reader' }),
          artifact({ slug: 'mine-shared', shared: true }),
          artifact({ slug: 'mine-private' }),
        ]),
      }),
    );
    renderAt('/artifacts');
    expect(
      within(screen.getByTestId('artifact-theirs-one')).getByTestId('artifact-shared').textContent,
    ).toBe('shared with you');
    expect(
      within(screen.getByTestId('artifact-mine-shared')).getByTestId('artifact-shared').textContent,
    ).toBe('shared');
    expect(
      within(screen.getByTestId('artifact-mine-private')).queryByTestId('artifact-shared'),
    ).toBeNull();
  });
});

describe('sharing an artifact from its page', () => {
  const BEA = { id: 'uBea', name: 'Bea', email: 'bea@example.com' };
  const CAL = { id: 'uCal', name: 'Cal', email: 'cal@example.com' };
  const PUBLIC_PATH = `/api/artifacts/public/vera-browser-panel/${'a'.repeat(32)}/`;
  const save = jest.fn();
  const publish = jest.fn();

  const open = (
    given: {
      everyone: boolean;
      people: (typeof BEA)[];
      publicPath?: string | null;
      publicExpiresAt?: string | null;
      artifactExpiresAt?: string | null;
    },
    found: (typeof BEA)[] = [],
    panel = true,
  ) => {
    mockTicket.mockReturnValue({
      data: ticket(),
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    });
    const data = { publicPath: null, ...given };
    mockShare.mockReturnValue({
      data,
      isError: false,
      refetch: jest.fn().mockResolvedValue({ data }),
    });
    mockSave.mockReturnValue({ mutateAsync: save });
    mockPublish.mockReturnValue({ mutateAsync: publish });
    mockPeople.mockReturnValue({ data: found, isSuccess: true });
    const view = renderAt('/artifacts/vera-browser-panel');
    if (panel) {
      fireEvent.click(screen.getByTestId('audience-button'));
    }
    return view;
  };

  const search = (text: string) =>
    fireEvent.change(screen.getByRole('combobox', { name: 'Find a person by name or email' }), {
      target: { value: text },
    });
  const choose = (access: 'people' | 'everyone' | 'link') =>
    fireEvent.click(screen.getByTestId(`artifact-share-access-${access}`));
  const press = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('artifact-share-save'));
    });
  };

  beforeEach(() => {
    mockStartup = {};
    save.mockReset().mockResolvedValue({});
    publish.mockReset().mockResolvedValue({});
    mockList.mockReset();
    mockTicket.mockReset();
  });

  it.each([
    ['nobody else', { everyone: false, people: [] }, 'Only you'],
    ['one person', { everyone: false, people: [BEA] }, 'Bea'],
    ['two people', { everyone: false, people: [BEA, CAL] }, 'Bea and 1 other'],
    ['everyone', { everyone: true, people: [BEA] }, 'Everyone'],
    [
      'a public link',
      { everyone: false, people: [], publicPath: PUBLIC_PATH },
      'Anyone with the link',
    ],
    [
      'a public link that has stopped',
      {
        everyone: false,
        people: [],
        publicPath: PUBLIC_PATH,
        publicExpiresAt: '2020-01-01T00:00:00.000Z',
      },
      'Only you',
    ],
  ])('reads %s on the button beside the title', (_case, given, state) => {
    open(given, [], false);
    expect(screen.getByTestId('audience-button').textContent).toBe(state);
  });

  it('keeps the button’s place without a state while the share is not read yet', () => {
    mockTicket.mockReturnValue(query({ data: ticket() }));
    mockShare.mockReturnValue({ data: undefined, isError: false });
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.getByTestId('audience-button').textContent).toBe('');
    expect(screen.getByTestId('audience-button').getAttribute('aria-busy')).toBe('true');
  });

  it('says the page’s own date when it goes before the link does, and that renewing does not move it', () => {
    const inDays = (days: number) =>
      new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    open({
      everyone: false,
      people: [],
      publicPath: PUBLIC_PATH,
      publicExpiresAt: inDays(90),
      artifactExpiresAt: inDays(14),
    });

    expect(screen.getByTestId('artifact-share-expiry').textContent).toContain(
      'It lasts as long as the page, until',
    );
    expect(screen.queryByTestId('artifact-share-expiry-fixed')).not.toBeNull();
  });

  it('lists who has it under the owner, in a panel named after the artifact', () => {
    open({ everyone: false, people: [] });
    expect(screen.getByTestId('artifact-share-owner').textContent).toBe('You, owner');
    expect(screen.getByTestId('artifact-share-people').querySelectorAll('li')).toHaveLength(1);
    expect(screen.getByRole('dialog').textContent).toContain('Who sees Pannello browser');
  });

  it('writes nothing before the primary press, and drops the choices when closed', () => {
    open({ everyone: false, people: [BEA] }, [CAL]);
    expect(screen.getByTestId('artifact-share-save').hasAttribute('disabled')).toBe(true);
    search('ca');
    fireEvent.click(screen.getByTestId('artifact-share-add-uCal'));
    fireEvent.click(screen.getByTestId('artifact-share-remove-uBea'));
    choose('link');
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByTestId('audience-button'));
    expect(screen.getByTestId('artifact-share-people').textContent).toContain('Bea');
    expect(screen.getByTestId('artifact-share-people').textContent).not.toContain('Cal');
    expect(screen.getByTestId('artifact-share-save').hasAttribute('disabled')).toBe(true);
  });

  it('saves the people chosen, keeping the rest of the share, and offers nobody twice', async () => {
    open({ everyone: false, people: [BEA] }, [BEA, CAL]);
    search('ca');
    expect(screen.queryByTestId('artifact-share-add-uBea')).toBeNull();
    fireEvent.click(screen.getByTestId('artifact-share-add-uCal'));
    await press();
    expect(save).toHaveBeenCalledWith({ everyone: false, users: ['uBea', 'uCal'] });
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps an edit over a share read again, and neither gives back nor takes away what changed elsewhere', async () => {
    const DAN = { id: 'uDan', name: 'Dan', email: 'dan@example.com' };
    const view = open({ everyone: false, people: [BEA] }, [CAL]);
    search('ca');
    fireEvent.click(screen.getByTestId('artifact-share-add-uCal'));

    const data = { everyone: false, people: [DAN], publicPath: null };
    mockShare.mockReturnValue({
      data,
      isError: false,
      refetch: jest.fn().mockResolvedValue({ data }),
    });
    view.again();
    const people = screen.getByTestId('artifact-share-people').textContent;
    expect(people).toContain('Cal');
    expect(people).toContain('Dan');
    expect(people).not.toContain('Bea');

    await press();
    expect(save).toHaveBeenCalledWith({ everyone: false, users: ['uDan', 'uCal'] });
  });

  it('writes its changes over what the server holds when Save is pressed, not over what the panel read', async () => {
    const DAN = { id: 'uDan', name: 'Dan', email: 'dan@example.com' };
    open({ everyone: false, people: [BEA] }, [CAL]);
    search('ca');
    fireEvent.click(screen.getByTestId('artifact-share-add-uCal'));
    const data = { everyone: false, people: [DAN], publicPath: null };
    mockShare.mockReturnValue({
      data: { everyone: false, people: [BEA], publicPath: null },
      isError: false,
      refetch: jest.fn().mockResolvedValue({ data }),
    });
    fireEvent.click(screen.getByTestId('artifact-share-access-everyone'));

    await press();
    expect(save).toHaveBeenCalledWith({ everyone: true, users: ['uDan', 'uCal'] });
  });

  it('keeps the panel and the choices when the share cannot be read again, and waits to save', () => {
    const view = open({ everyone: false, people: [BEA] }, [CAL]);
    search('ca');
    fireEvent.click(screen.getByTestId('artifact-share-add-uCal'));

    mockShare.mockReturnValue({
      data: { everyone: false, people: [BEA], publicPath: null },
      isError: true,
      refetch: jest.fn(),
    });
    view.again();
    expect(screen.queryByTestId('artifact-share-load-error')).not.toBeNull();
    expect(screen.getByTestId('artifact-share-people').textContent).toContain('Cal');
    expect(screen.getByTestId('artifact-share-save').hasAttribute('disabled')).toBe(true);
  });

  it('says the limit is reached at fifty people', () => {
    const many = Array.from({ length: 50 }, (_, index) => ({
      id: `u${index}`,
      name: `Person ${index}`,
      email: `p${index}@example.com`,
    }));
    open({ everyone: false, people: many });
    expect(screen.getByTestId('artifact-share-limit').textContent).toContain('50');
  });

  it('opens the link last, after the share it narrows', async () => {
    open({ everyone: false, people: [BEA] });
    fireEvent.click(screen.getByTestId('artifact-share-remove-uBea'));
    choose('link');
    await press();
    expect(save).toHaveBeenCalledWith({ everyone: false, users: [] });
    expect(publish).toHaveBeenCalledWith({ enabled: true });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
  });

  it('closes the public link before it narrows the people', async () => {
    open({ everyone: false, people: [BEA, CAL], publicPath: PUBLIC_PATH });
    fireEvent.click(screen.getByTestId('artifact-share-remove-uCal'));
    choose('people');
    await press();
    expect(publish).toHaveBeenCalledWith({ enabled: false });
    expect(save).toHaveBeenCalledWith({ everyone: false, users: ['uBea'] });
    expect(publish.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
  });

  it('keeps the choices, says so, and writes nothing more when the link could not be closed', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    publish.mockRejectedValue(new Error('nope'));
    open({ everyone: false, people: [BEA, CAL], publicPath: PUBLIC_PATH });
    fireEvent.click(screen.getByTestId('artifact-share-remove-uCal'));
    choose('people');
    await press();

    expect(save).not.toHaveBeenCalled();
    expect(screen.getByTestId('artifact-share-error').textContent).toBe(
      'The sharing could not be saved. Try again.',
    );
    expect(screen.getByTestId('artifact-share-people').textContent).not.toContain('Cal');
    expect((screen.getByTestId('artifact-share-access-people') as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByTestId('artifact-share-save').hasAttribute('disabled')).toBe(false);
  });

  it('names a guest invited from the panel in the share, saved with the rest, and marks one already in it', async () => {
    const OLD = { id: 'uOld', name: 'old', email: 'old@outside.test', guest: true };
    const GUEST = { id: 'uGwen', name: 'gwen', email: 'gwen@outside.test' };
    mockStartup = { guestInvites: { days: 30, maxDays: 90, perPerson: 10 } };
    mockRequestGet.mockResolvedValue({
      guests: [],
      limits: { days: 30, maxDays: 90, perPerson: 10 },
    });
    mockRequestPost.mockResolvedValue({
      guest: { ...GUEST, scope: ['artifacts'], expiresAt: '2026-11-19T00:00:00.000Z' },
      link: 'https://vera.example.test/invite#t',
      existing: false,
    });
    open({ everyone: false, people: [BEA, OLD] });
    expect(screen.getByTestId('artifact-share-people').textContent).toContain(
      'old@outside.test \u00b7 Guest',
    );

    fireEvent.change(screen.getByTestId('guest-invite-email'), {
      target: { value: 'gwen@outside.test' },
    });
    fireEvent.click(screen.getByTestId('guest-invite-submit'));
    await screen.findByTestId('guest-invite-link');
    expect(mockRequestPost).toHaveBeenCalledWith(expect.stringContaining('/api/tenant/guests'), {
      email: 'gwen@outside.test',
      days: 30,
      scope: ['artifacts'],
    });
    expect(save).not.toHaveBeenCalled();
    await press();
    expect(save).toHaveBeenCalledWith({ everyone: false, users: ['uBea', 'uOld', 'uGwen'] });
  });

  it('offers no guest invitation to a person who may not invite one', () => {
    mockStartup = {};
    open({ everyone: false, people: [] });
    expect(screen.queryByTestId('guest-invite')).toBeNull();
  });

  it('reads the share again when the panel opens, and saves nothing until it answers', () => {
    const refetch = jest.fn();
    mockTicket.mockReturnValue(query({ data: ticket() }));
    mockShare.mockReturnValue({
      data: { publicPath: null, everyone: false, people: [BEA] },
      isError: false,
      isFetching: true,
      refetch,
    });
    mockSave.mockReturnValue({ mutateAsync: save });
    mockPublish.mockReturnValue({ mutateAsync: publish });
    mockPeople.mockReturnValue({ data: undefined });
    renderAt('/artifacts/vera-browser-panel');
    expect(refetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('audience-button'));
    expect(refetch).toHaveBeenCalled();
    choose('everyone');
    expect(screen.getByTestId('artifact-share-save').hasAttribute('disabled')).toBe(true);
  });

  it('offers to renew a link that has stopped without opening the fold', () => {
    open({
      everyone: false,
      people: [],
      publicPath: PUBLIC_PATH,
      publicExpiresAt: '2020-01-01T00:00:00.000Z',
    });
    const expiry = screen.getByTestId('artifact-share-expiry');
    expect(expiry.closest('details')).toBeNull();
  });

  it('offers the three access choices and says what the others will see', () => {
    open({ everyone: true, people: [] });
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect((screen.getByTestId('artifact-share-access-everyone') as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByTestId('artifact-share-sees').textContent).toContain('only you answer');
    choose('link');
    expect(screen.getByTestId('artifact-share-sees').textContent).toContain('no sign-in');
  });

  it('tells a reader the link is on, and lets the owner’s button say it', () => {
    open({ everyone: false, people: [], publicPath: PUBLIC_PATH }, [], false);
    expect(screen.queryByTestId('artifact-public')).toBeNull();
    cleanup();
    mockTicket.mockReturnValue(query({ data: ticket({ public: true, role: 'reader' }) }));
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.getByTestId('artifact-public').textContent).toBe('Public link on');
    expect(screen.queryByTestId('audience-button')).toBeNull();
  });

  describe('Copy link', () => {
    const writeText = jest.fn(() => Promise.resolve());
    beforeEach(() => {
      writeText.mockClear();
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });

    it('copies the public address while the link is on', () => {
      open({ everyone: false, people: [], publicPath: PUBLIC_PATH });
      fireEvent.click(screen.getByTestId('artifact-share-copy'));
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}${PUBLIC_PATH}`);
    });

    it('copies where the artifact opens in the app otherwise, and says it was copied', async () => {
      open({ everyone: true, people: [] });
      expect(screen.getByTestId('artifact-share-copy').textContent).toBe('Copy link');
      fireEvent.click(screen.getByTestId('artifact-share-copy'));
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/artifacts/vera-browser-panel`,
      );
      expect(await screen.findByText('Copied')).toBeTruthy();
    });
  });

  it('says nobody was found', () => {
    open({ everyone: false, people: [] }, []);
    search('zz');
    expect(screen.getByText('No results found')).not.toBeNull();
  });
});

describe('deleting an artifact', () => {
  const mutate = jest.fn();
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    mockList.mockReset();
    mockTicket.mockReset();
    mutate.mockReset();
    mockDelete.mockReturnValue({ mutate, isLoading: false, isError: false });
    resetArtifactThumbCache();
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:thumb';
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
  });
  afterEach(() => jest.useRealTimers());

  it('shows the viewer’s delete button to the owner only', () => {
    mockTicket.mockReturnValue(query({ data: ticket() }));
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.queryByTestId('artifact-delete')).not.toBeNull();
    cleanup();
    mockTicket.mockReturnValue(query({ data: ticket({ role: 'reader' }) }));
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.queryByTestId('artifact-delete')).toBeNull();
  });

  it('asks first, naming the artifact and saying it cannot be undone, and deletes nothing until confirmed', () => {
    mockTicket.mockReturnValue(query({ data: ticket() }));
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('artifact-delete'));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Pannello browser: elenco prima o pagina prima');
    expect(dialog.textContent).toContain('cannot be undone');
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('artifact-delete-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('deletes on confirmation and goes back to the list', () => {
    mutate.mockImplementation((_vars: unknown, options: { onSuccess: () => void }) =>
      options.onSuccess(),
    );
    mockTicket.mockReturnValue(query({ data: ticket() }));
    mockList.mockReturnValue(query({ data: list([]) }));
    renderAt('/artifacts/vera-browser-panel');
    fireEvent.click(screen.getByTestId('artifact-delete'));
    fireEvent.click(screen.getByTestId('artifact-delete-confirm'));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('artifact-back')).toBeNull();
    expect(screen.getByTestId('artifacts-open-label')).toBeTruthy();
  });

  it('adds the expiry date to the viewer’s meta line when there is one, and not when it never expires', () => {
    mockTicket.mockReturnValue(
      query({ data: ticket({ expiresAt: new Date(NOW + 2 * DAY).toISOString() }) }),
    );
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.getByTestId('artifact-meta').textContent).toContain('Expires on Oct 21');
    cleanup();
    mockTicket.mockReturnValue(query({ data: ticket({ expiresAt: null }) }));
    renderAt('/artifacts/vera-browser-panel');
    expect(screen.getByTestId('artifact-meta').textContent).not.toContain('Expires');
  });
});
