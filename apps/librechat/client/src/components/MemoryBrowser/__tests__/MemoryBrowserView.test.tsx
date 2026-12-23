import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import MemoryBrowserView from '../MemoryBrowserView';
import { columnHiddenAtom } from '../columnHidden';
import { projectColour } from '../../MemoryMap/colours';
import type { MemoryItem, MemoryPage } from '../types';
import store from '~/store';
import { formatWhen } from '~/utils/format';

/** The real strings of both locales, with named values filled in the way i18next does. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
      const plural =
        values?.count === undefined
          ? undefined
          : table[`${key}_${values.count === 1 ? 'one' : 'other'}`];
      return (plural ?? table[key] ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: {
      appTitle: (globalThis as { __title?: string }).__title,
      memoryGroupEnabled: (globalThis as { __group?: boolean }).__group,
    },
  }),
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Button: require('react').forwardRef(
    ({ children, loading: _loading, ...props }: any, ref: any) => (
      <button ref={ref} {...props}>
        {children}
      </button>
    ),
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
  Switch: ({ checked, onCheckedChange, ...props }: any) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      {...props}
    />
  ),
  /** A wide window unless a test says phone (under 768px) or narrow (under 1024px). */
  useMediaQuery: (query: string) => {
    const { __phone, __narrow } = globalThis as { __phone?: boolean; __narrow?: boolean };
    if (query.includes('max-width: 767px')) return __phone === true;
    if (query.includes('min-width: 1024px')) return __phone !== true && __narrow !== true;
    return false;
  },
  Popover: ({ children }: any) => <>{children}</>,
  PopoverTrigger: ({ children }: any) => <>{children}</>,
  PopoverContent: ({ children }: any) => <div>{children}</div>,
  StatusBadge: ({ label, icon: _icon, tone: _tone, busy: _busy, ...props }: any) => (
    <span {...props}>{label}</span>
  ),
}));

jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({ items, testId }: any) => (
    <div data-testid={testId}>
      {items.map((one: any) => (
        <button key={one.id} type="button" onClick={one.onSelect}>
          {one.label}
        </button>
      ))}
    </div>
  ),
}));
jest.mock('~/components/TenantSettings/ui', () => ({
  StepDialog: ({ title, children, footer }: any) => (
    <div role="dialog" aria-label={title}>
      {children}
      {footer}
    </div>
  ),
}));

const mockUseMemoryBrowser = jest.fn();
const mockUseMemoryTags = jest.fn();
const mockRemove = jest.fn();
const mockRestore = jest.fn();
jest.mock('../useMemoryBrowser', () => ({
  ...jest.requireActual('../useMemoryBrowser'),
  useMemoryBrowser: (...args: unknown[]) => mockUseMemoryBrowser(...args),
  useMemoryTags: (...args: unknown[]) => mockUseMemoryTags(...args),
  useMemoryRemoval: () => ({
    remove: { mutate: mockRemove, isLoading: false, isError: false, reset: jest.fn() },
    restore: { mutate: mockRestore, isLoading: false, isError: false },
  }),
}));

/** What the gate says about the questions and the pause: the tests below set these, the others get a person with nothing waiting and memory on. */
const mockQuestions = jest.fn();
const mockPause = jest.fn();
const mockAnswer = jest.fn();
const mockAnswerState: { error: unknown } = { error: null };
const mockUndo = jest.fn();
jest.mock('../useMaintenance', () => ({
  useMemoryQuestions: (...args: unknown[]) => mockQuestions(...args),
  useAnswerQuestion: () => ({
    mutate: mockAnswer,
    isLoading: false,
    isError: mockAnswerState.error != null,
    error: mockAnswerState.error,
  }),
  useUndoSettlement: () => ({ mutate: mockUndo, isLoading: false, isError: false }),
  useMemoryPause: () => mockPause(),
}));
const mockLayout = jest.fn();
jest.mock('../../MemoryMap/useMemoryMap', () => ({
  useMapLayout: (enabled: boolean) => mockLayout(enabled),
}));
jest.mock('../CleanupPanel', () => ({ CleanupPanel: () => <div data-testid="cleanup-stub" /> }));

jest.mock('../../MemoryMap/MemoryMapView', () => ({
  __esModule: true,
  default: (props: {
    windowFrom?: string;
    type: string | null;
    project: string | null;
    corner?: React.ReactNode;
  }) => (
    <div
      data-testid="map-stub"
      data-from={props.windowFrom ?? ''}
      data-type={props.type ?? ''}
      data-project={props.project ?? ''}
    >
      {props.corner}
    </div>
  ),
}));
jest.mock('../../MemoryMap/MapSearch', () => ({
  __esModule: true,
  default: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input
      role="combobox"
      aria-controls="map-results"
      aria-expanded={false}
      data-testid="map-search-stub"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

const DOC = '67ae9333-c7ff-4626-a83e-cccc1316d808';

const item = (over: Partial<MemoryItem>): MemoryItem => ({
  id: 'm1',
  text: 'Never send a mail as a new message when asked to reply.',
  type: 'world',
  tags: ['lesson'],
  invalidated: false,
  edited: false,
  redacted: false,
  at: '2026-09-30T10:25:13.922Z',
  removable: false,
  provenance: {
    kind: 'document',
    documentId: DOC,
    context: 'general',
    retainedAt: '2026-09-30T10:25:13.922Z',
  },
  ...over,
});

const ITEMS: MemoryItem[] = [
  item({}),
  item({
    id: 'm2',
    text: 'Luca vuole una bozza prima di ogni invio.',
    type: 'observation',
    tags: [],
    provenance: {
      kind: 'derived',
      sourceCount: 3,
      documentCount: 5,
      documents: [
        { documentId: 'aaaaaaaa-0000', retainedAt: '2026-09-29T08:00:00.000Z' },
        { documentId: 'bbbbbbbb-0000', retainedAt: null },
      ],
      retainedAt: '2026-09-30T10:25:13.922Z',
    },
  }),
  item({
    id: 'm3',
    text: 'The CI token is [REDACTED:github_token].',
    redacted: true,
    provenance: { kind: 'none' },
  }),
];

const page = (over: Partial<MemoryPage> = {}): MemoryPage => ({
  bank: 'luca',
  items: ITEMS,
  counts: { all: 3 },
  nextOffset: null,
  retaining: 0,
  ...over,
});

const query = (over: Record<string, unknown> = {}) => ({
  data: { pages: [page()] },
  isLoading: false,
  isFetching: false,
  isError: false,
  error: null,
  refetch: jest.fn(),
  hasNextPage: false,
  fetchNextPage: jest.fn(),
  isFetchingNextPage: false,
  ...over,
});

const stamp = (iso: string, locale: string) => formatWhen(iso, locale);

function renderView(lang = 'en-US', entry = '/memory?view=list') {
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  return render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <MemoryRouter initialEntries={[entry]}>
        <MemoryBrowserView />
      </MemoryRouter>
    </RecoilRoot>,
  );
}

const choose = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => {
  localStorage.clear();
  getDefaultStore().set(columnHiddenAtom, false);
  (globalThis as { __phone?: boolean }).__phone = false;
  (globalThis as { __narrow?: boolean }).__narrow = false;
  mockLayout.mockReturnValue({ data: undefined });
});

/** A deployment where the gate does not answer: no Maintenance tab, no memory switch. */
const noGate = () => {
  mockQuestions.mockReturnValue({
    query: { isLoading: false, isError: true },
    open: [],
    openCount: null,
    settled: [],
    settledCount: 0,
    unavailable: true,
  });
  mockPause.mockReturnValue({ query: {}, change: { mutate: jest.fn() }, notConfigured: true });
};

describe('MemoryBrowserView', () => {
  beforeEach(() => {
    noGate();
    (globalThis as { __title?: string }).__title = undefined;
    (globalThis as { __group?: boolean }).__group = undefined;
    mockUseMemoryTags.mockReset();
    mockUseMemoryTags.mockReturnValue({ data: undefined });
    mockUseMemoryBrowser.mockReset();
    mockUseMemoryBrowser.mockReturnValue(query());
  });

  it('is one column of cards over the bank the server names, with nothing that edits one in place', () => {
    renderView();

    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
    expect(screen.queryByTestId('memory-readonly')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Memory');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('names whose memory it is from the deployment’s title, in both languages', () => {
    (globalThis as { __title?: string }).__title = 'Vera';
    const { unmount } = renderView('en-US');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe("Vera's memory");
    unmount();

    renderView('it-IT');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Memoria di Vera');
  });

  it('puts the text first, then the kind and where it came from, then any flag', () => {
    renderView('it-IT');

    const [fact, , redacted] = screen.getAllByTestId('memory-card');
    expect(within(fact).getByTestId('memory-type').textContent).toBe('Mondo');
    const order = [...fact.querySelectorAll('p, [data-testid="memory-type"]')].map(
      (node) => node.tagName + (node.getAttribute('data-testid') ?? ''),
    );
    expect(order[0]).toBe('P');
    expect(order.indexOf('SPANmemory-type')).toBeLessThan(order.indexOf('Pmemory-provenance'));
    expect(
      redacted.lastElementChild?.contains(within(redacted).getByTestId('memory-redacted')),
    ).toBe(true);
  });

  it('shows the memory text as it was retained, in any language, never translated', () => {
    renderView('en-US');

    expect(screen.getByText('Luca vuole una bozza prima di ogni invio.')).toBeTruthy();
  });

  it('puts a provenance line on every card', () => {
    renderView();

    const lines = screen.getAllByTestId('memory-provenance');
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.getAttribute('data-kind'))).toEqual([
      'document',
      'derived',
      'none',
    ]);
  });

  it('names the note a fact came from, its context and when it was retained, through Intl', () => {
    renderView('en-US');

    const [line] = screen.getAllByTestId('memory-provenance');
    expect(line.textContent).toContain(`Retained ${stamp('2026-09-30T10:25:13.922Z', 'en-US')}`);
    expect(line.textContent).toContain('note 67ae9333');
    expect(line.textContent).not.toContain(DOC);
    expect(line.textContent).toContain('context general');
  });

  it('says what an observation was built from, and how many notes there are beyond those listed', () => {
    renderView('en-US');

    const line = screen.getAllByTestId('memory-provenance')[1];
    expect(line.textContent).toContain('Built from 3 memories');
    expect(line.textContent).toContain('notes aaaaaaaa, bbbbbbbb +3');
  });

  it('says there is no origin rather than naming one', () => {
    renderView();

    const line = screen.getAllByTestId('memory-provenance')[2];
    expect(line.textContent).toContain('No origin is recorded for this memory');
    expect(line.textContent).not.toMatch(/note|Retained/);
  });

  it('flags a redacted value in amber and keeps the redaction mark visible', () => {
    renderView();

    const cards = screen.getAllByTestId('memory-card');
    expect(within(cards[2]).getByTestId('memory-redacted').textContent).toBe(
      'Sensitive value redacted',
    );
    expect(cards[2].textContent).toContain('[REDACTED:github_token]');
    expect(within(cards[0]).queryByTestId('memory-redacted')).toBeNull();
  });

  it('replaces invisible and bidi characters in the text and the tags instead of drawing them', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [item({ text: 'pay\u202Eevil\u200Bnow', tags: ['a\u200Fb'] })],
            }),
          ],
        },
      }),
    );
    renderView();

    const card = screen.getByTestId('memory-card');
    expect(card.textContent).not.toMatch(/[\u202E\u200B\u200F]/);
    expect(card.textContent).toContain('pay evil now');
  });

  it("prints a row's tags as names, with the group, and leaves an unknown prefix as written", () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [
                item({
                  tags: [
                    'client:immobilsistem',
                    'machine:devbox-2',
                    'project:rebase-hub',
                    'topic:x',
                  ],
                }),
              ],
            }),
          ],
        },
      }),
    );
    renderView();

    const tags = within(screen.getByTestId('memory-card')).getAllByRole('listitem');
    expect(tags.map((one) => one.textContent)).toEqual([
      'Client: Immobilsistem',
      'Machine: devbox-2',
      'Project: Rebase hub',
      'topic:x',
    ]);
  });

  it('keeps the joiners other scripts need and replaces the characters that draw nothing', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [
                item({ text: 'می\u200Cخواهم 👨\u200D👩 hidden\u{E0041}\u{E0042}tags\u{E0100}' }),
              ],
            }),
          ],
        },
      }),
    );
    renderView();

    const text = screen.getByTestId('memory-card').textContent ?? '';
    expect(text).toContain('می\u200Cخواهم');
    expect(text).toContain('👨\u200D👩');
    // eslint-disable-next-line no-misleading-character-class
    expect(text).not.toMatch(/[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u);
    expect(text).toContain('hidden  tags');
  });

  it('draws one card for an id that two pages both hold', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: { pages: [page({ items: [ITEMS[0]] }), page({ items: [ITEMS[0], ITEMS[1]] })] },
      }),
    );
    renderView();

    expect(screen.getAllByTestId('memory-card')).toHaveLength(2);
  });

  it('has one status region, always there, that says what is loading or shown', () => {
    const { unmount } = renderView();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByTestId('memory-status').textContent).toBe('3 memories shown');
    unmount();

    mockUseMemoryBrowser.mockReturnValue(query({ isFetching: true }));
    renderView();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByTestId('memory-status').textContent).toBe('Loading the memory');
    expect(screen.getByTestId('memory-cards').parentElement?.getAttribute('aria-busy')).toBe(
      'true',
    );
  });

  it('shows on the card why a memory matters, since a listed one has no other place to say it', () => {
    const text = 'The kettle is descaled. | Where: the kitchen | It keeps the taste';
    mockUseMemoryBrowser.mockReturnValue(
      query({ data: { pages: [page({ items: [item({ text })] })] } }),
    );
    renderView();

    expect(screen.getAllByTestId('memory-fact').map((fact) => fact.textContent)).toEqual([
      'Where: the kitchen',
      'Why: It keeps the taste',
    ]);
  });

  it('puts the text in as text: markup in a memory stays inert', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [page({ items: [item({ text: '<img src=x onerror=alert(1)> **bold**' })] })],
        },
      }),
    );
    const { container } = renderView();

    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('memory-card').textContent).toContain(
      '<img src=x onerror=alert(1)> **bold**',
    );
  });

  it('speaks Italian with every string a key: no key name reaches the page', () => {
    const { container } = renderView('it-IT');

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Memoria');
    const [first, second, third] = screen.getAllByTestId('memory-provenance');
    expect(first.textContent).toContain(`Salvato ${stamp('2026-09-30T10:25:13.922Z', 'it-IT')}`);
    expect(first.textContent).toContain('nota 67ae9333');
    expect(first.textContent).toContain('contesto general');
    expect(second.textContent).toContain('Costruita da 3 memorie');
    expect(second.textContent).toContain('note aaaaaaaa');
    expect(third.textContent).toContain('Per questo ricordo non è registrata alcuna origine');
    expect(container.textContent).toContain('Valore sensibile oscurato');
    expect(container.textContent).not.toMatch(/com_memory_/);
  });

  it('asks for the kind and the period the two selects name, and back to all', () => {
    renderView();

    choose('memory-filter-type', 'observation');
    choose('memory-filter-period', 'days30');
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith({
      type: 'observation',
      q: '',
      archive: 'mine',
      tags: [],
      range: 'days30',
    });

    choose('memory-filter-type', '');
    choose('memory-filter-period', 'all');
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith({
      type: null,
      q: '',
      archive: 'mine',
      tags: [],
      range: 'all',
    });
  });

  it('searches after a pause, with the text trimmed', () => {
    jest.useFakeTimers();
    try {
      renderView();
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '  draft  ' } });
      act(() => {
        jest.advanceTimersByTime(400);
      });

      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith({
        type: null,
        q: 'draft',
        archive: 'mine',
        tags: [],
        range: 'all',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('guides an empty bank', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [],
              counts: { all: 0 },
            }),
          ],
        },
      }),
    );
    renderView();

    expect(screen.getByText('Nothing is remembered yet')).toBeTruthy();
    expect(screen.queryByTestId('memory-card')).toBeNull();
  });

  it('says a search found nothing and clears it', () => {
    jest.useFakeTimers();
    try {
      mockUseMemoryBrowser.mockReturnValue(
        query({
          data: {
            pages: [
              page({
                items: [],
                counts: { all: 0 },
              }),
            ],
          },
        }),
      );
      renderView();
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
      act(() => {
        jest.advanceTimersByTime(400);
      });

      expect(screen.getByText(/Nothing remembered matches/)).toBeTruthy();
      fireEvent.click(screen.getByText('Clear filters'));
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith({
        type: null,
        q: '',
        archive: 'mine',
        tags: [],
        range: 'all',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('says the bank is still retaining, in both numbers', () => {
    mockUseMemoryBrowser.mockReturnValue(query({ data: { pages: [page({ retaining: 1 })] } }));
    const { unmount } = renderView();
    expect(screen.getByTestId('memory-retaining').textContent).toContain(
      '1 operation is still running',
    );
    unmount();

    mockUseMemoryBrowser.mockReturnValue(query({ data: { pages: [page({ retaining: 3 })] } }));
    renderView();
    expect(screen.getByTestId('memory-retaining').textContent).toContain(
      '3 operations are still running',
    );
  });

  it('shows the shared loader while loading', () => {
    mockUseMemoryBrowser.mockReturnValue(query({ data: undefined, isLoading: true }));
    renderView();

    expect(screen.getByTestId('loading').textContent).toBe('Loading the memory');
  });

  it('says what failed and offers a retry', () => {
    const refetch = jest.fn();
    mockUseMemoryBrowser.mockReturnValue(
      query({ data: undefined, isError: true, error: new Error('x'), refetch }),
    );
    renderView();

    expect(screen.getByRole('alert').textContent).toContain('The memory could not be loaded');
    fireEvent.click(screen.getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
  });

  it('says plainly when this deployment has no memory, with no retry', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: undefined,
        isError: true,
        error: { response: { data: { code: 'MEMORY_NOT_CONFIGURED' } } },
      }),
    );
    renderView();

    expect(screen.getByRole('alert').textContent).toContain(
      'This deployment has no memory to show.',
    );
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('says plainly when the role lacks the memory section (403), with no retry', () => {
    mockUseMemoryBrowser.mockReturnValue(
      query({ data: undefined, isError: true, error: { response: { status: 403 } } }),
    );
    renderView();

    expect(screen.getByRole('alert').textContent).toContain(
      'This section is not available to you.',
    );
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it('offers older items while there are more', () => {
    const fetchNextPage = jest.fn();
    mockUseMemoryBrowser.mockReturnValue(query({ hasNextPage: true, fetchNextPage }));
    renderView();

    fireEvent.click(screen.getByText('Show more'));
    expect(fetchNextPage).toHaveBeenCalled();
  });

  describe('the two archives and the other labels', () => {
    const TAGS = {
      data: {
        tags: [
          { tag: 'client:acme', count: 3 },
          { tag: 'project:launch', count: 2 },
          { tag: 'role:admin', count: 1 },
          { tag: 'lesson', count: 4 },
        ],
      },
    };
    const labelNames = () => screen.getAllByTestId('memory-label').map((row) => row.textContent);
    const openLabels = () => fireEvent.click(screen.getByTestId('memory-labels-toggle'));

    it('has no archive choice, and reads the personal archive, where the tenant has no group memory', () => {
      renderView();

      expect(screen.queryByTestId('memory-archive')).toBeNull();
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'mine' }),
      );
    });

    it('offers "Mia" and "Del gruppo" in Italian, and switching the archive clears the filters', () => {
      (globalThis as { __group?: boolean }).__group = true;
      mockUseMemoryTags.mockReturnValue(TAGS);
      renderView('it-IT');

      const archive = screen.getByTestId('memory-archive') as HTMLSelectElement;
      expect([...archive.options].map((one) => one.textContent)).toEqual(['Mia', 'Del gruppo']);

      fireEvent.click(screen.getByTestId('memory-project'));
      openLabels();
      fireEvent.click(screen.getByRole('button', { name: /^Acme/ }));
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'mine', tags: ['project:launch', 'client:acme'] }),
      );
      choose('memory-archive', 'group');
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'group', tags: [] }),
      );
      expect(mockUseMemoryTags).toHaveBeenLastCalledWith('group');
    });

    it('takes one label of a kind at a time, since no memory has two clients, and adds up the rest', () => {
      mockUseMemoryTags.mockReturnValue({
        data: {
          tags: [...TAGS.data.tags, { tag: 'client:globex', count: 2 }, { tag: 'idea', count: 1 }],
        },
      });
      renderView();
      openLabels();
      const press = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
      const asked = (tags: string[]) =>
        expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(expect.objectContaining({ tags }));

      press(/^Acme/);
      press(/^Admin/);
      press(/^Globex/);
      asked(['role:admin', 'client:globex']);
      press(/^lesson/);
      press(/^idea/);
      asked(['role:admin', 'client:globex', 'lesson', 'idea']);
      press(/^Globex/);
      asked(['role:admin', 'lesson', 'idea']);
    });

    it('keeps every tag that is not a project under "Other labels", folded, grouped and never as prefix:value', () => {
      mockUseMemoryTags.mockReturnValue(TAGS);
      renderView();

      expect(screen.queryByTestId('memory-label')).toBeNull();
      openLabels();
      expect(labelNames()).toEqual(['Acme3', 'Admin1', 'lesson4']);
      expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(
        ['Client', 'Role', 'Other'],
      );

      const row = screen.getByRole('button', { name: /^Acme/ });
      fireEvent.click(row);
      openLabels();
      /* Folded again, the chosen one stays in sight. */
      expect(labelNames()).toEqual(['Acme3']);
      expect(screen.getByTestId('memory-label')).toHaveAttribute('aria-pressed', 'true');
    });

    it('reaches any tag of a long list through its field', () => {
      const many = Array.from({ length: 300 }, (_, at) => ({
        tag: `topic-${at}`,
        count: 300 - at,
      }));
      mockUseMemoryTags.mockReturnValue({ data: { tags: many } });
      renderView();
      openLabels();

      expect(screen.getAllByTestId('memory-label')).toHaveLength(300);
      fireEvent.change(screen.getByTestId('memory-labels-search'), {
        target: { value: 'topic-299' },
      });
      expect(labelNames()).toEqual(['topic-2991']);
    });

    it('marks a group memory as the group’s, and names who added it only when the server sent a name', () => {
      (globalThis as { __group?: boolean }).__group = true;
      mockUseMemoryBrowser.mockReturnValue(
        query({
          data: {
            pages: [
              page({ items: [item({ id: 'g1', addedBy: 'Sam Rossi' }), item({ id: 'g2' })] }),
            ],
          },
        }),
      );
      renderView('it-IT');
      choose('memory-archive', 'group');

      const origins = screen.getAllByTestId('memory-group-origin').map((o) => o.textContent);
      expect(origins).toEqual(['Del gruppo \u00b7 aggiunta da Sam Rossi', 'Del gruppo']);
    });

    it('shows no group origin in the personal archive', () => {
      renderView();

      expect(screen.queryByTestId('memory-group-origin')).toBeNull();
    });
  });

  describe('removing a memory', () => {
    const removable = (over: Partial<MemoryItem> = {}) =>
      item({ id: 'r1', text: 'A fact to remove.', removable: true, ...over });
    const open = (items: MemoryItem[]) => {
      mockUseMemoryBrowser.mockReturnValue(
        query({
          data: {
            pages: [page({ items, counts: { all: 1 } })],
          },
        }),
      );
      renderView();
    };

    beforeEach(() => {
      mockRemove.mockReset();
      mockRestore.mockReset();
    });

    it('offers Remove only on a memory the server marked removable', () => {
      open([removable(), item({ id: 'p2', removable: false })]);

      expect(screen.getAllByTestId('memory-menu')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    });

    it('asks first, and changes nothing until the person confirms; cancelling leaves the card', () => {
      open([removable()]);
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('A fact to remove.')).toBeTruthy();
      expect(within(dialog).getByText(/kept in the archive, not deleted/)).toBeTruthy();
      expect(mockRemove).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByText('Cancel'));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(mockRemove).not.toHaveBeenCalled();
      expect(screen.getAllByTestId('memory-card')).toHaveLength(1);
    });

    it('removes the confirmed memory from the list and puts it back with Cancel', () => {
      open([removable()]);
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      fireEvent.click(screen.getByTestId('memory-remove-confirm'));
      expect(mockRemove.mock.calls[0][0]).toBe('r1');

      act(() => mockRemove.mock.calls[0][1].onSuccess());
      expect(screen.queryByTestId('memory-card')).toBeNull();
      expect(screen.getByTestId('memory-undo').textContent).toContain('Memory removed.');

      fireEvent.click(screen.getByTestId('memory-undo-button'));
      expect(mockRestore.mock.calls[0][0]).toBe('r1');
      act(() => mockRestore.mock.calls[0][1].onSuccess());
      expect(screen.getAllByTestId('memory-card')).toHaveLength(1);
      expect(screen.queryByTestId('memory-undo')).toBeNull();
    });

    it('lets the undo go after a few seconds, keeping the memory removed', () => {
      jest.useFakeTimers();
      try {
        open([removable()]);
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
        fireEvent.click(screen.getByTestId('memory-remove-confirm'));
        act(() => mockRemove.mock.calls[0][1].onSuccess());
        expect(screen.getByTestId('memory-undo')).toBeTruthy();

        act(() => {
          jest.advanceTimersByTime(8100);
        });
        expect(screen.queryByTestId('memory-undo')).toBeNull();
        expect(screen.queryByTestId('memory-card')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('says in Italian whose archive it is when the team archive is asked about', () => {
      (globalThis as { __group?: boolean }).__group = true;
      mockUseMemoryBrowser.mockReturnValue(
        query({ data: { pages: [page({ items: [removable()] })] } }),
      );
      renderView('it-IT');
      choose('memory-archive', 'group');
      fireEvent.click(screen.getByRole('button', { name: 'Rimuovi' }));

      expect(screen.getByText(/dalla memoria del team/)).toBeTruthy();
    });
  });

  it('groups the memories under a heading per period, newest first', () => {
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString();
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [
                item({ id: 'a', at: day(0) }),
                item({ id: 'b', at: day(3) }),
                item({ id: 'c', at: day(2000) }),
                item({ id: 'd', at: null, provenance: { kind: 'none' } }),
              ],
            }),
          ],
        },
      }),
    );
    renderView();

    const headings = screen.getAllByTestId('memory-period').map((h) => h.textContent);
    expect(headings[0]).toBe('Today');
    expect(headings[1]).toBe('This week');
    expect(headings[2]).toMatch(/\d{4}/);
    expect(headings[3]).toBe('No date');
  });

  it('sits a memory with no day of its own under the day its card says it was saved', () => {
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString();
    const saved = (back: number) => ({
      kind: 'document' as const,
      documentId: DOC,
      context: null,
      retainedAt: day(back),
    });
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [
                item({ id: 'a', at: null, provenance: saved(0) }),
                item({ id: 'b', at: null, provenance: saved(1) }),
                item({ id: 'c', at: null, provenance: saved(4) }),
              ],
            }),
          ],
        },
      }),
    );
    renderView();

    expect(screen.getAllByTestId('memory-period').map((h) => h.textContent)).toEqual([
      'Today',
      'Yesterday',
      'This week',
    ]);
  });

  it('reads the saved moment right in Italian whether it is a word or a date', () => {
    const at = new Date(Date.now() - 86_400_000);
    at.setHours(22, 10, 0, 0);
    mockUseMemoryBrowser.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              items: [
                item({
                  at: null,
                  provenance: {
                    kind: 'document',
                    documentId: DOC,
                    context: null,
                    retainedAt: at.toISOString(),
                  },
                }),
              ],
            }),
          ],
        },
      }),
    );
    renderView('it-IT');

    const [line] = screen.getAllByTestId('memory-provenance');
    expect(line.textContent).toContain('Salvato ieri 22:10');
    expect(line.textContent).not.toContain('il ieri');
  });
});

describe('the Mappa and Elenco tabs', () => {
  const tabs = () => screen.getAllByRole('tab').map((tab) => tab.textContent);

  beforeEach(() => {
    noGate();
    (globalThis as { __phone?: boolean }).__phone = false;
    (globalThis as { __group?: boolean }).__group = undefined;
    mockUseMemoryTags.mockReturnValue({ data: undefined });
    mockUseMemoryBrowser.mockReturnValue(query());
  });
  afterEach(() => {
    (globalThis as { __phone?: boolean }).__phone = false;
  });

  it('opens on the map on a desktop, with Mappa the first tab and the list a click away', () => {
    renderView('en-US', '/memory');

    expect(tabs()).toEqual(['Map', 'List']);
    expect(screen.getByRole('tab', { name: 'Map' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('map-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('memory-card')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /List/ }));
    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
    expect(screen.queryByTestId('map-stub')).toBeNull();
  });

  it('opens on the list on a phone, with Elenco the first tab', () => {
    (globalThis as { __phone?: boolean }).__phone = true;
    renderView('en-US', '/memory');

    expect(tabs()).toEqual(['List', 'Map']);
    expect(screen.getByRole('tab', { name: /List/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
    expect(screen.queryByTestId('map-stub')).toBeNull();
  });

  it('keeps the tab the address names, on either device', () => {
    renderView('en-US', '/memory?view=list');
    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
  });

  it('is the list alone for the team archive, which has no themes to draw', () => {
    (globalThis as { __group?: boolean }).__group = true;
    renderView('en-US', '/memory');
    expect(screen.getByTestId('map-stub')).toBeInTheDocument();

    choose('memory-archive', 'group');
    expect(screen.queryByTestId('map-stub')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Map' })).toBeNull();
    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
  });

  it('hands the map the kind and period chosen, and does not filter the list by what the map’s search holds', () => {
    jest.useFakeTimers();
    renderView('en-US', '/memory');

    choose('memory-filter-type', 'world');
    choose('memory-filter-period', 'days30');
    expect(screen.getByTestId('map-stub').getAttribute('data-from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(screen.getByTestId('map-stub')).toHaveAttribute('data-type', 'world');

    fireEvent.change(screen.getByTestId('map-search-stub'), { target: { value: 'mario' } });
    act(() => {
      jest.advanceTimersByTime(400);
    });
    // The map filters what it holds: the list's query keeps the whole archive, so a filter asks the server nothing.
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: '', type: null, range: 'all' }),
    );
    jest.useRealTimers();
  });
});

describe('the column beside the map and the list', () => {
  const layout = {
    count: 1200,
    themes: [{ id: 'th-a', name: 'Garden' }],
    projects: [
      { name: 'acme', count: 200 },
      { name: '', count: 40 },
      { name: 'homebase', count: 960 },
    ],
  };
  const TAGS = {
    data: {
      tags: [
        { tag: 'project:acme', count: 7 },
        { tag: 'project:homebase', count: 31 },
        { tag: 'client:acme', count: 3 },
      ],
    },
  };
  const projects = () => screen.getAllByTestId('memory-project');
  const stub = () => screen.getByTestId('map-stub');
  const goTo = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

  beforeEach(() => {
    noGate();
    (globalThis as { __group?: boolean }).__group = undefined;
    mockUseMemoryTags.mockReturnValue(TAGS);
    mockUseMemoryBrowser.mockReturnValue(query());
    mockLayout.mockReturnValue({ data: { layout, version: 'v1' } });
  });

  it('lists the map’s projects, most memories first, each with its count and the colour it has on the map', () => {
    renderView('en-US', '/memory');

    expect(projects().map((row) => row.textContent)).toEqual(['homebase960', 'acme200']);
    expect(screen.getByTestId('memory-project-all').textContent).toBe('All projects1,200');
    expect(screen.getByTestId('memory-project-none').textContent).toBe('No project40');
    expect(screen.getByTestId('memory-totals').textContent).toBe('1 theme, 2 projects');
    const swatches = screen
      .getAllByTestId('memory-swatch')
      .map((s) => s.getAttribute('data-colour'));
    /** The last is the grey of the memories of no project. */
    expect(swatches).toEqual([
      projectColour(2, 'homebase'),
      projectColour(0, 'acme'),
      projectColour(1, ''),
    ]);
  });

  it('keeps the project, the kind and the period across map and list, and "All projects" clears the project', () => {
    renderView('en-US', '/memory');
    fireEvent.click(projects()[1]);
    choose('memory-filter-type', 'world');
    expect(stub()).toHaveAttribute('data-project', 'acme');

    goTo(/List/);
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'world', tags: ['project:acme'] }),
    );
    expect(projects()[1]).toHaveAttribute('aria-pressed', 'true');

    goTo(/Map/);
    expect(stub()).toHaveAttribute('data-project', 'acme');
    expect(stub()).toHaveAttribute('data-type', 'world');

    fireEvent.click(screen.getByTestId('memory-project-all'));
    expect(stub()).toHaveAttribute('data-project', '');
    expect(stub()).toHaveAttribute('data-type', 'world');
  });

  it('takes the counts from the list’s tags where there is no map, and shows no number it was not given', () => {
    mockLayout.mockReturnValue({ data: undefined, isError: true });
    mockUseMemoryBrowser.mockReturnValue(query({ data: undefined }));
    renderView('en-US', '/memory?view=list');

    expect(projects().map((row) => row.textContent)).toEqual(['homebase31', 'acme7']);
    expect(screen.queryByTestId('memory-swatch')).toBeNull();
    expect(screen.getByTestId('memory-project-all').textContent).toBe('All projects');
    expect(screen.getByTestId('memory-column').textContent).not.toContain('\u2013');
  });

  it('keeps the whole archive’s count on "All projects" while a filter narrows the list', () => {
    mockLayout.mockReturnValue({ data: undefined });
    renderView('en-US', '/memory?view=list');
    mockUseMemoryBrowser.mockReturnValue(
      query({ data: { pages: [page({ counts: { all: 1 } })] } }),
    );
    fireEvent.click(projects()[0]);

    expect(screen.getByTestId('memory-project-all').textContent).toBe('All projects3');
  });

  it('gives the group archive the list and the same column, with no map asked for', () => {
    (globalThis as { __group?: boolean }).__group = true;
    renderView('en-US', '/memory');
    choose('memory-archive', 'group');

    expect(screen.queryByTestId('map-stub')).toBeNull();
    expect(mockLayout).toHaveBeenLastCalledWith(false);
    expect(projects().map((row) => row.textContent)).toEqual(['homebase31', 'acme7']);
    expect(screen.queryByTestId('memory-swatch')).toBeNull();
    fireEvent.click(projects()[0]);
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ archive: 'group', tags: ['project:homebase'] }),
    );
  });

  it('opens the list when a label is chosen on the map, which holds none', () => {
    renderView('en-US', '/memory');
    fireEvent.click(screen.getByTestId('memory-labels-toggle'));
    fireEvent.click(screen.getByTestId('memory-label'));

    expect(screen.queryByTestId('map-stub')).toBeNull();
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ tags: ['client:acme'] }),
    );
  });

  it('hides, stays hidden on this device, and comes back from the control on the view, which says how many filters are on', () => {
    const { unmount } = renderView('en-US', '/memory');
    fireEvent.click(projects()[0]);
    fireEvent.click(screen.getByTestId('memory-column-hide'));
    expect(screen.queryByTestId('memory-column')).toBeNull();
    expect(localStorage.getItem('memoryColumnHidden')).toBe('true');
    unmount();

    renderView('en-US', '/memory');
    expect(screen.queryByTestId('memory-column')).toBeNull();
    fireEvent.click(screen.getByTestId('memory-column-show'));
    expect(screen.getByTestId('memory-column')).toBeTruthy();
    expect(localStorage.getItem('memoryColumnHidden')).toBe('false');
  });

  it('is one Filters sheet under 1024px, opened beside the search, saying how many filters are on', () => {
    (globalThis as { __narrow?: boolean }).__narrow = true;
    renderView('en-US', '/memory?view=list');

    expect(screen.queryByTestId('memory-column')).toBeNull();
    expect(screen.getByRole('searchbox')).toBeTruthy();
    const open = screen.getByTestId('memory-filters-open');
    expect(screen.queryByTestId('memory-filters-on')).toBeNull();

    fireEvent.click(open);
    const sheet = within(screen.getByRole('dialog', { name: 'Filters' }));
    expect(sheet.queryByRole('searchbox')).toBeNull();
    expect(sheet.queryByTestId('memory-column-hide')).toBeNull();
    fireEvent.click(sheet.getAllByTestId('memory-project')[0]);
    fireEvent.change(sheet.getByTestId('memory-filter-type'), { target: { value: 'world' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Done' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('memory-filters-on').textContent).toBe('2');
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'world', tags: ['project:homebase'] }),
    );
  });
});

describe('the Maintenance tab', () => {
  const side = (id: string, text: string, date: string, tags: string[]) => ({
    id,
    text,
    type: 'world' as const,
    date,
    tags,
  });
  const question = (over: Record<string, unknown> = {}) => ({
    id: 'a1b2c3d4e5f60718',
    a: side('a', 'The posts run on Monday and Friday.', '2026-12-01T09:00:00.000Z', [
      'project:site',
    ]),
    b: side('b', 'The posts stopped on 9 December.', '2026-12-10T09:00:00.000Z', ['project:blog']),
    class: 'real_conflict',
    reason: 'One says they run, the other that they stopped.',
    priority: 0,
    createdAt: '2026-12-11T09:00:00.000Z',
    deferred: false,
    undone: false,
    ...over,
  });
  const settledItem = () => ({
    id: 'f0e1d2c3b4a59687',
    a: side('s-a', 'The shop opens at nine.', '2026-11-01T09:00:00.000Z', ['project:shop']),
    b: side('s-b', 'The shop opens at ten.', '2026-12-15T09:00:00.000Z', ['project:shop']),
    class: 'superseded',
    reason: 'The later memory replaces the earlier one.',
    source: 'cleanup',
    settled: { invalidated: 's-a', side: 'a', at: '2026-12-16T09:00:00.000Z' },
  });
  const gate = (over: Record<string, unknown> = {}) =>
    mockQuestions.mockReturnValue({
      query: { isLoading: false, isError: false, hasNextPage: false },
      open: [question()],
      openCount: 1,
      settled: [settledItem()],
      settledCount: 1,
      unavailable: false,
      ...over,
    });
  const tabs = () => screen.getAllByRole('tab').map((tab) => tab.textContent);

  beforeEach(() => {
    jest.clearAllMocks();
    mockAnswerState.error = null;
    (globalThis as { __phone?: boolean }).__phone = false;
    (globalThis as { __group?: boolean }).__group = undefined;
    mockUseMemoryTags.mockReturnValue({ data: undefined });
    mockUseMemoryBrowser.mockReturnValue(query());
    mockPause.mockReturnValue({
      query: { data: { bank: 'luca', paused: false, at: null, by: null } },
      change: { mutate: jest.fn(), isLoading: false, isError: false },
      notConfigured: false,
    });
    gate();
  });

  it('is the third tab with the count of open questions on it, in both languages', () => {
    gate({ openCount: 1234 });
    renderView('en-US', '/memory');
    expect(tabs()).toEqual(['Map', 'List', 'Maintenance1,234']);
    cleanup();

    renderView('it-IT', '/memory');
    expect(tabs()).toEqual(['Mappa', 'Elenco', 'Manutenzione1.234']);
  });

  it('is not there where the gate does not answer, and the group archive keeps no tabs for a member', () => {
    noGate();
    renderView('en-US', '/memory');
    expect(tabs()).toEqual(['Map', 'List']);
  });

  it('gives an administrator the group archive questions as a second tab beside the list', () => {
    (globalThis as { __group?: boolean }).__group = true;
    renderView('en-US', '/memory');
    choose('memory-archive', 'group');

    expect(mockQuestions).toHaveBeenLastCalledWith('group');
    expect(tabs()).toEqual(['List', 'Maintenance1']);
  });

  it('shows both memories with their dates and tags, in the order the gate gave, and what the cleanup did with an undo', () => {
    renderView('en-US', '/memory?view=maintenance');

    expect(screen.getByRole('tab', { name: /Maintenance/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const card = screen.getByTestId('memory-question');
    expect(
      within(screen.getByTestId('memory-question-a')).getByText(
        'The posts run on Monday and Friday.',
      ),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId('memory-question-b')).getByText('The posts stopped on 9 December.'),
    ).toBeTruthy();
    expect(within(screen.getByTestId('memory-question-a')).getByText('Project: Site')).toBeTruthy();
    expect(within(screen.getByTestId('memory-question-b')).getByText('Project: Blog')).toBeTruthy();
    expect(within(screen.getByTestId('memory-question-a')).getByText(/recorded/)).toBeTruthy();
    expect(within(card).getByText('Real conflict')).toBeTruthy();
    expect(within(card).getByText('Changes how it acts')).toBeTruthy();
    expect(screen.getByTestId('memory-questions-count').textContent).toBe('1 open question');

    const week = screen.getByTestId('memory-week');
    expect(within(week).getByTestId('memory-settled-away').textContent).toContain(
      'The shop opens at nine.',
    );
    expect(within(week).getByTestId('memory-settled-kept').textContent).toContain(
      'The shop opens at ten.',
    );
    fireEvent.click(within(week).getByTestId('memory-settled-undo'));
    expect(mockUndo).toHaveBeenCalledWith('f0e1d2c3b4a59687');
  });

  it('lists a correction a voice recorded beside the cleanup’s own changes, with the same undo', () => {
    gate({ settled: [{ ...settledItem(), id: 'aa11bb22cc33dd44', source: 'correction' }] });
    renderView('en-US', '/memory?view=maintenance');

    const row = screen.getByTestId('memory-settled');
    expect(within(row).getByText('Corrected in chat')).toBeTruthy();
    expect(within(row).queryByText('May be replaced')).toBeNull();
    fireEvent.click(within(row).getByTestId('memory-settled-undo'));
    expect(mockUndo).toHaveBeenCalledWith('aa11bb22cc33dd44');
  });

  it('lists a question the cleanup closed as not a contradiction with both memories as they were asked, counts it apart, and Undo reopens it', () => {
    gate({
      settled: [
        {
          ...settledItem(),
          id: 'dd11ee22ff334455',
          source: 'recheck',
          settled: { invalidated: null, side: null, at: '2026-12-17T09:00:00.000Z' },
        },
        settledItem(),
      ],
      settledCount: 1,
      dismissedCount: 1,
    });
    renderView('en-US', '/memory?view=maintenance');

    const week = screen.getByTestId('memory-week');
    expect(week.textContent).toContain('1 change · Not contradictions: 1');
    const row = within(week).getByTestId('memory-dismissed');
    expect(within(row).getByText('Not a contradiction')).toBeTruthy();
    expect(within(row).getByTestId('memory-dismissed-a').textContent).toContain(
      'The shop opens at nine.',
    );
    expect(within(row).getByTestId('memory-dismissed-b').textContent).toContain(
      'The shop opens at ten.',
    );
    expect(within(row).queryByText('Put away')).toBeNull();
    expect(within(week).getAllByTestId('memory-settled')).toHaveLength(1);
    fireEvent.click(within(row).getByTestId('memory-dismissed-undo'));
    expect(mockUndo).toHaveBeenCalledWith('dd11ee22ff334455');
  });

  it('names what a closed question about a rule was compared with', () => {
    gate({
      settled: [
        {
          ...settledItem(),
          id: 'dd11ee22ff334456',
          source: 'recheck',
          kind: 'rule',
          rule: { target: 'rules.md' },
          settled: { invalidated: null, side: null, at: '2026-12-17T09:00:00.000Z' },
        },
      ],
      settledCount: 0,
      dismissedCount: 1,
    });
    renderView('en-US', '/memory?view=maintenance');

    const row = screen.getByTestId('memory-dismissed');
    expect(within(row).getByText('Memory')).toBeTruthy();
    expect(within(row).getByText('Rule in rules.md')).toBeTruthy();
    expect(screen.getByTestId('memory-week').textContent).toContain('Not contradictions: 1');
    expect(screen.getByTestId('memory-week').textContent).not.toMatch(/\d+ changes?/);
  });

  it('answers keep first, keep second and later with one click each', () => {
    renderView('en-US', '/memory?view=maintenance');

    fireEvent.click(screen.getByRole('button', { name: 'Keep the first' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep the second' }));
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));

    expect(mockAnswer.mock.calls.map(([call]) => call)).toEqual([
      { id: 'a1b2c3d4e5f60718', answer: { kind: 'keep_a' } },
      { id: 'a1b2c3d4e5f60718', answer: { kind: 'keep_b' } },
      { id: 'a1b2c3d4e5f60718', answer: { kind: 'later' } },
    ]);
  });

  it('shows the proposed rewrite for "both hold" and applies it only on a yes', () => {
    gate({
      open: [question({ proposedRewrite: 'Posts ran Monday and Friday until 9 December.' })],
    });
    renderView('en-US', '/memory?view=maintenance');

    fireEvent.click(screen.getByRole('button', { name: 'Both hold' }));
    expect(mockAnswer).not.toHaveBeenCalled();
    expect(screen.getByTestId('memory-question-rewrite').textContent).toContain(
      'Posts ran Monday and Friday until 9 December.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'No, keep both as they are' }));
    expect(mockAnswer).toHaveBeenLastCalledWith({
      id: 'a1b2c3d4e5f60718',
      answer: { kind: 'both', applyRewrite: false },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Yes, use it and put both away' }));
    expect(mockAnswer).toHaveBeenLastCalledWith({
      id: 'a1b2c3d4e5f60718',
      answer: { kind: 'both', applyRewrite: true },
    });
  });

  it('answers "both hold" at once when no rewrite is proposed', () => {
    renderView('en-US', '/memory?view=maintenance');

    fireEvent.click(screen.getByRole('button', { name: 'Both hold' }));

    expect(screen.queryByTestId('memory-question-rewrite')).toBeNull();
    expect(mockAnswer).toHaveBeenCalledWith({
      id: 'a1b2c3d4e5f60718',
      answer: { kind: 'both', applyRewrite: false },
    });
  });

  it('takes an answer of their own only when it has text', () => {
    renderView('en-US', '/memory?view=maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Write my own' }));

    const save = screen.getByTestId('memory-question-own-save');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByTestId('memory-question-own-text'), {
      target: { value: '  Posts pause in August only.  ' },
    });
    fireEvent.click(save);

    expect(mockAnswer).toHaveBeenCalledWith({
      id: 'a1b2c3d4e5f60718',
      answer: { kind: 'own', text: 'Posts pause in August only.' },
    });
  });

  describe('a memory against a rule or a skill', () => {
    const rule = () =>
      question({
        id: 'b1b2c3d4e5f60718',
        kind: 'rule',
        class: 'rule_conflict',
        a: side('m', 'The posts moved to Tuesday and Thursday.', '2026-12-14T09:00:00.000Z', [
          'project:site',
        ]),
        b: side(
          'rules/rules.md',
          '- Publish the posts on Monday and Friday.',
          '2026-11-02T09:00:00.000Z',
          [],
        ),
        rule: { target: 'rules/rules.md', after: '- Publish the posts on Tuesday and Thursday.' },
      });
    const skill = (scope: 'library' | 'team' = 'library') =>
      question({
        id: 'c1b2c3d4e5f60718',
        kind: 'skill',
        class: scope === 'team' ? 'team_skill_conflict' : 'skill_conflict',
        a: side('m', 'The report goes out on Friday now.', '2026-12-12T09:00:00.000Z', []),
        b: side(
          'weekly-report',
          'Send the report every Thursday morning.',
          '2026-11-20T09:00:00.000Z',
          [],
        ),
        skill: { scope, name: 'weekly-report', after: 'Send the report every Friday afternoon.' },
      });

    it('shows the memory and the rule with the date each was written, and what changing the rule would leave', () => {
      gate({ open: [rule()] });
      renderView('en-US', '/memory?view=maintenance');

      expect(screen.getByTestId('memory-question-class').textContent).toBe('Contradicts a rule');
      expect(within(screen.getByTestId('memory-question-a')).getByText('Memory')).toBeTruthy();
      expect(within(screen.getByTestId('memory-question-a')).getByText(/recorded/)).toBeTruthy();
      expect(
        within(screen.getByTestId('memory-question-b')).getByText('Rule in rules/rules.md'),
      ).toBeTruthy();
      expect(
        within(screen.getByTestId('memory-question-b')).getByText(/last changed/),
      ).toBeTruthy();
      expect(screen.getByTestId('memory-question-after').textContent).toContain(
        '- Publish the posts on Tuesday and Thursday.',
      );
      expect(screen.queryByRole('button', { name: 'Keep the first' })).toBeNull();
    });

    it('answers a rule by changing it or by calling the memory wrong, and each answer says what it does', () => {
      gate({ open: [rule()] });
      renderView('en-US', '/memory?view=maintenance');

      expect(screen.getByTestId('memory-question-effects').textContent).toMatch(
        /approves the proposal/,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Change the rule' }));
      fireEvent.click(screen.getByRole('button', { name: 'The memory is wrong' }));
      fireEvent.click(screen.getByRole('button', { name: 'Later' }));

      expect(mockAnswer.mock.calls.map(([call]) => call)).toEqual([
        { id: 'b1b2c3d4e5f60718', answer: { kind: 'update_rule' } },
        { id: 'b1b2c3d4e5f60718', answer: { kind: 'memory_wrong' } },
        { id: 'b1b2c3d4e5f60718', answer: { kind: 'later' } },
      ]);
    });

    it('answers a skill by updating it, calling the memory wrong or saying both hold', () => {
      gate({ open: [skill()] });
      renderView('en-US', '/memory?view=maintenance');

      expect(screen.getByTestId('memory-question-class').textContent).toBe('Contradicts a skill');
      expect(
        within(screen.getByTestId('memory-question-b')).getByText('Skill weekly-report'),
      ).toBeTruthy();
      expect(screen.getByTestId('memory-question-after').textContent).toContain(
        'Send the report every Friday afternoon.',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Update the skill' }));
      fireEvent.click(screen.getByRole('button', { name: 'The memory is wrong' }));
      fireEvent.click(screen.getByRole('button', { name: 'Both hold' }));

      expect(mockAnswer.mock.calls.map(([call]) => call)).toEqual([
        { id: 'c1b2c3d4e5f60718', answer: { kind: 'update_skill' } },
        { id: 'c1b2c3d4e5f60718', answer: { kind: 'memory_wrong' } },
        { id: 'c1b2c3d4e5f60718', answer: { kind: 'both', applyRewrite: false } },
      ]);
    });

    it('says when the rule or the skill is newer than the memory, offers no change, and puts "the memory is out of date" first', () => {
      const newer = (q: ReturnType<typeof rule> | ReturnType<typeof skill>, extra: object) => ({
        ...q,
        sourceNewer: true,
        ...extra,
      });
      gate({
        open: [
          newer(rule(), { rule: { target: 'rules/rules.md' } }),
          newer(skill(), { skill: { scope: 'library', name: 'weekly-report' } }),
        ],
      });
      renderView('en-US', '/memory?view=maintenance');

      expect(screen.getAllByTestId('memory-question-newer')).toHaveLength(2);
      expect(screen.getAllByTestId('memory-question-newer')[1].textContent).toMatch(
        /The skill was changed after this memory was recorded/,
      );
      expect(screen.queryByTestId('memory-question-after')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Change the rule' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Update the skill' })).toBeNull();
      const firstGroup = screen.getAllByRole('group', { name: 'Answer' })[0];
      expect(within(firstGroup).getAllByRole('button')[0].textContent).toBe(
        'The memory is out of date',
      );
      fireEvent.click(screen.getAllByRole('button', { name: 'The memory is out of date' })[0]);
      fireEvent.click(screen.getAllByRole('button', { name: 'Both hold' })[0]);
      expect(mockAnswer.mock.calls.map(([call]) => call)).toEqual([
        { id: 'b1b2c3d4e5f60718', answer: { kind: 'memory_wrong' } },
        { id: 'b1b2c3d4e5f60718', answer: { kind: 'both', applyRewrite: false } },
      ]);
    });

    it('speaks the newer-text question in Italian with every string a key', () => {
      gate({
        open: [
          { ...skill(), sourceNewer: true, skill: { scope: 'library', name: 'weekly-report' } },
        ],
      });
      renderView('it-IT', '/memory?view=maintenance');
      expect(screen.getByRole('button', { name: 'Il ricordo è superato' })).toBeTruthy();
      expect(screen.getByTestId('memory-question-newer').textContent).toMatch(/più probabile/);
      expect(screen.getByTestId('memory-maintenance').textContent).not.toMatch(/com_memory_/);
    });

    it('names a team skill as the team’s, and speaks Italian with every string a key', () => {
      gate({ open: [skill('team')] });
      renderView('it-IT', '/memory?view=maintenance');

      expect(screen.getByTestId('memory-question-class').textContent).toBe(
        'Contraddice una skill del team',
      );
      expect(
        within(screen.getByTestId('memory-question-b')).getByText('Skill del team weekly-report'),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Aggiorna la skill' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Il ricordo è sbagliato' })).toBeTruthy();
      expect(screen.getByTestId('memory-maintenance').textContent).not.toMatch(/com_memory_/);
    });

    it('says why an answer failed: a role without the capability, a skill that refused the change', () => {
      gate({ open: [skill()] });
      mockAnswerState.error = { response: { status: 403 } };
      renderView('en-US', '/memory?view=maintenance');
      expect(screen.getByTestId('memory-question-error').textContent).toMatch(
        /may not change rules or skills/,
      );
    });

    it('lists a memory put away by an answer with the rule it was kept against, and an undo', () => {
      gate({
        open: [],
        openCount: 0,
        settled: [
          {
            ...settledItem(),
            id: 'd1b2c3d4e5f60718',
            source: 'rule',
            class: 'rule_conflict',
            b: side(
              'rules/rules.md',
              '- Publish the posts on Monday and Friday.',
              '2026-11-02T09:00:00.000Z',
              [],
            ),
          },
        ],
      });
      renderView('en-US', '/memory?view=maintenance');

      expect(
        within(screen.getByTestId('memory-settled-kept')).getByText(/last changed/),
      ).toBeTruthy();
      expect(screen.getByTestId('memory-settled-undo')).toBeTruthy();
    });
  });

  it('shows each memory of a question with why it matters', () => {
    gate({
      open: [
        question({
          a: side(
            'a',
            'The posts run on Monday. | When: 2026-12-01 | The office reads them',
            '2026-12-01T12:00:00.000Z',
            [],
          ),
        }),
      ],
      settled: [],
    });
    renderView('en-US', '/memory?view=maintenance');

    expect(screen.getByTestId('memory-question').textContent).toContain(
      'Why: The office reads them',
    );
    expect(screen.getByTestId('memory-question').textContent).not.toContain('|');
  });

  it('says so when nothing is open and nothing changed this week', () => {
    gate({ open: [], openCount: 0, settled: [], settledCount: 0 });
    renderView('en-US', '/memory?view=maintenance');

    expect(screen.getByTestId('memory-questions-empty')).toBeTruthy();
    expect(screen.getByTestId('memory-week-empty')).toBeTruthy();
    expect(screen.queryByTestId('memory-question')).toBeNull();
  });

  it('puts the cleanup, with its schedule, in the tab of the person’s own archive only', () => {
    renderView('en-US', '/memory?view=maintenance');
    expect(screen.getByTestId('cleanup-stub')).toBeTruthy();
  });

  it('has a memory switch on every tab that says what it does, and turning it off sends true', () => {
    const change = { mutate: jest.fn(), isLoading: false, isError: false };
    mockPause.mockReturnValue({
      query: { data: { bank: 'luca', paused: false, at: null, by: null } },
      change,
      notConfigured: false,
    });
    renderView('en-US', '/memory?view=list');

    expect(screen.getByTestId('memory-pause-state').textContent).toMatch(/^On\./);
    fireEvent.click(screen.getByRole('switch'));
    expect(change.mutate).toHaveBeenCalledWith(true);
  });

  it('shows a paused memory as paused and turns it back on with one click', () => {
    const change = { mutate: jest.fn(), isLoading: false, isError: false };
    mockPause.mockReturnValue({
      query: { data: { bank: 'luca', paused: true, at: '2026-12-19T10:00:00.000Z', by: null } },
      change,
      notConfigured: false,
    });
    renderView('it-IT', '/memory?view=maintenance');

    expect(screen.getByTestId('memory-pause').getAttribute('data-paused')).toBe('true');
    expect(screen.getByTestId('memory-pause-state').textContent).toMatch(/^In pausa\./);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('switch'));
    expect(change.mutate).toHaveBeenCalledWith(false);
  });

  it('draws no switch where the gate is not there', () => {
    noGate();
    renderView('en-US', '/memory');
    expect(screen.queryByTestId('memory-pause')).toBeNull();
  });
});
