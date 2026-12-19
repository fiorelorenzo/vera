import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import MemoryBrowserView from '../MemoryBrowserView';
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
  useMediaQuery: (query: string) =>
    (globalThis as { __phone?: boolean }).__phone === true && query.includes('max-width: 767px'),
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

jest.mock('../../MemoryMap/MemoryMapView', () => ({
  __esModule: true,
  default: (props: { range: string; type: string | null; search: React.ReactNode }) => (
    <div data-testid="map-stub" data-range={props.range} data-type={props.type ?? ''}>
      {props.search}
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
  counts: { all: 3, world: 2, experience: 0, observation: 1 },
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

describe('MemoryBrowserView', () => {
  beforeEach(() => {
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
    expect(screen.getByText('luca').tagName).toBe('CODE');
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

  it('shows no count on a chip before anything has loaded', () => {
    mockUseMemoryBrowser.mockReturnValue(query({ data: undefined, isLoading: true }));
    renderView();

    expect(screen.getByTestId('memory-filter-all').textContent).toBe('All\u2013');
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

  it('counts each kind on its chip and asks for the kind a chip names, then clears back to all', () => {
    renderView();

    expect(screen.getByTestId('memory-filter-observation').textContent).toBe('Observations1');
    expect(screen.getByTestId('memory-filter-all').textContent).toBe('All3');

    fireEvent.click(screen.getByTestId('memory-filter-observation'));
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith({
      type: 'observation',
      q: '',
      archive: 'mine',
      tags: [],
      range: 'all',
    });
    expect(screen.getByTestId('memory-filter-observation').getAttribute('aria-pressed')).toBe(
      'true',
    );

    fireEvent.click(screen.getByTestId('memory-filter-all'));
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
              counts: { all: 0, world: 0, experience: 0, observation: 0 },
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
                counts: { all: 0, world: 0, experience: 0, observation: 0 },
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

  describe('the two archives and the tag chips', () => {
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

    it('has no tabs, and reads the personal archive, where the tenant has no group memory', () => {
      renderView();

      expect(screen.queryByRole('tablist', { name: /^(Which memory|Quale memoria)$/ })).toBeNull();
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'mine' }),
      );
    });

    it('offers "Mia" and "Del gruppo" in Italian, and switches the archive and clears the tags', () => {
      (globalThis as { __group?: boolean }).__group = true;
      mockUseMemoryTags.mockReturnValue(TAGS);
      renderView('it-IT');

      const tabs = within(
        screen.getByRole('tablist', { name: /^(Which memory|Quale memoria)$/ }),
      ).getAllByRole('tab');
      expect(tabs.map((tab) => tab.textContent)).toEqual(['Mia', 'Del gruppo']);
      expect(tabs[0].getAttribute('aria-selected')).toBe('true');

      fireEvent.click(screen.getAllByTestId('memory-tag-chip')[0]);
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'mine', tags: ['client:acme'] }),
      );
      fireEvent.click(tabs[1]);
      expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(
        expect.objectContaining({ archive: 'group', tags: [] }),
      );
      expect(mockUseMemoryTags).toHaveBeenLastCalledWith('group');
      expect(screen.getByTestId('memory-archive-group').getAttribute('aria-selected')).toBe('true');
    });

    it('moves between the archive tabs with the arrow keys, only the selected tab in the tab order', () => {
      (globalThis as { __group?: boolean }).__group = true;
      mockUseMemoryTags.mockReturnValue(TAGS);
      renderView();

      const [mine, group] = within(
        screen.getByRole('tablist', { name: /^(Which memory|Quale memoria)$/ }),
      ).getAllByRole('tab');
      expect([mine.tabIndex, group.tabIndex]).toEqual([0, -1]);
      fireEvent.keyDown(mine, { key: 'ArrowRight' });
      expect(group.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(group);
      expect([mine.tabIndex, group.tabIndex]).toEqual([-1, 0]);
      fireEvent.keyDown(group, { key: 'Home' });
      expect(mine.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(mine);
    });

    it('tells two tags apart that would read the same once their prefix is dropped', () => {
      mockUseMemoryTags.mockReturnValue({
        data: {
          tags: [
            { tag: 'client:seaview', count: 9 },
            { tag: 'project:seaview', count: 4 },
            { tag: 'client:acme', count: 3 },
          ],
        },
      });
      renderView();

      expect(screen.getAllByTestId('memory-tag-chip').map((chip) => chip.textContent)).toEqual([
        'Client: Seaview9',
        'Project: Seaview4',
        'Acme3',
      ]);
    });

    it('reads a machine tag as the machine name and a slug as a name, never as prefix:value', () => {
      mockUseMemoryTags.mockReturnValue({
        data: {
          tags: [
            { tag: 'machine:devbox-2', count: 5 },
            { tag: 'project:rebase-hub', count: 2 },
          ],
        },
      });
      renderView();

      expect(screen.getAllByTestId('memory-tag-chip').map((chip) => chip.textContent)).toEqual([
        'devbox-25',
        'Rebase hub2',
      ]);
    });

    it('wraps the chips onto as many lines as they need, each pressable, with no sideways scroll', () => {
      mockUseMemoryTags.mockReturnValue(TAGS);
      renderView();

      const row = screen.getByTestId('memory-tag-row');
      expect(row.className).toContain('flex-wrap');
      expect(row.className).not.toContain('overflow-x');
      expect(screen.getAllByTestId('memory-tag-chip').map((chip) => chip.textContent)).toEqual([
        'Acme3',
        'Launch2',
        'Admin1',
        'lesson4',
      ]);
      expect(screen.queryByTestId('memory-tags-more')).toBeNull();
      const chip = screen.getAllByTestId('memory-tag-chip')[1];
      fireEvent.click(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('false');
    });

    it('holds every tag past the first few under "More tags", never dropping one, and a search reaches any of them', () => {
      const many = Array.from({ length: 300 }, (_, at) => ({
        tag: `topic-${at}`,
        count: 300 - at,
      }));
      mockUseMemoryTags.mockReturnValue({ data: { tags: many } });
      renderView();

      expect(screen.getAllByTestId('memory-tag-chip')).toHaveLength(6);
      const more = screen.getByTestId('memory-tags-more');
      expect(more.textContent).toContain('294');
      expect(more.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(more);
      expect(more.getAttribute('aria-expanded')).toBe('true');
      const panel = screen.getByTestId('memory-tags-panel');
      expect(within(panel).getAllByTestId('memory-tag-chip')).toHaveLength(294);

      fireEvent.change(within(panel).getByTestId('memory-tags-search'), {
        target: { value: 'topic-299' },
      });
      expect(
        within(panel)
          .getAllByTestId('memory-tag-chip')
          .map((c) => c.textContent),
      ).toEqual(['topic-2991']);
    });

    it('keeps a chosen tag in sight when it came from the long list', () => {
      const many = Array.from({ length: 30 }, (_, at) => ({ tag: `topic-${at}`, count: 30 - at }));
      mockUseMemoryTags.mockReturnValue({ data: { tags: many } });
      renderView();

      fireEvent.click(screen.getByTestId('memory-tags-more'));
      const panel = screen.getByTestId('memory-tags-panel');
      fireEvent.click(within(panel).getAllByTestId('memory-tag-chip')[3]);

      const row = screen.getByTestId('memory-tag-row');
      const pressed = within(row)
        .getAllByTestId('memory-tag-chip')
        .filter((chip) => chip.getAttribute('aria-pressed') === 'true');
      expect(pressed.map((chip) => chip.textContent)).toEqual(['topic-921']);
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
      fireEvent.click(screen.getByTestId('memory-archive-group'));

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
            pages: [page({ items, counts: { all: 1, world: 1, experience: 0, observation: 0 } })],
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
      fireEvent.click(screen.getByTestId('memory-archive-group'));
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

    expect(tabs()).toEqual(['Map', 'List3']);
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

    expect(tabs()).toEqual(['List3', 'Map']);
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

    fireEvent.click(screen.getByTestId('memory-archive-group'));
    expect(screen.queryByTestId('map-stub')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Map' })).toBeNull();
    expect(screen.getAllByTestId('memory-card')).toHaveLength(3);
  });

  it('hands the map the kind and period chosen, and does not filter the list by what the map’s search holds', () => {
    jest.useFakeTimers();
    renderView('en-US', '/memory');

    fireEvent.click(screen.getByTestId('memory-filter-world'));
    fireEvent.click(screen.getByTestId('memory-window-days30'));
    expect(screen.getByTestId('map-stub')).toHaveAttribute('data-range', 'days30');
    expect(screen.getByTestId('map-stub')).toHaveAttribute('data-type', 'world');

    fireEvent.change(screen.getByTestId('map-search-stub'), { target: { value: 'mario' } });
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(mockUseMemoryBrowser).toHaveBeenLastCalledWith(expect.objectContaining({ q: '' }));
    jest.useRealTimers();
  });
});
