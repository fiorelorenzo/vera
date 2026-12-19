import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import MemoryMapView from '../MemoryMapView';
import { ENTITIES_FIRST, ENTITIES_MORE } from '../scene';
import type { MapFly } from '../MemoryMapView';
import type { MemoryDetail } from '../types';
import store from '~/store';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Button: require('react').forwardRef(
    (
      {
        children,
        loading: _l,
        ...props
      }: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean },
      ref: React.Ref<HTMLButtonElement>,
    ) => (
      <button ref={ref} {...props}>
        {children}
      </button>
    ),
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  useMediaQuery: (query: string) => {
    const flags = globalThis as { __phone?: boolean };
    if (query.includes('max-width: 767px')) return flags.__phone === true;
    if (query.includes('min-width: 1024px')) return flags.__phone !== true;
    return false;
  },
}));
jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({
    items,
    testId,
  }: {
    items: { id: string; label: string; onSelect: () => void }[];
    testId: string;
  }) => (
    <div data-testid={testId}>
      {items.map((one) => (
        <button key={one.id} type="button" onClick={one.onSelect}>
          {one.label}
        </button>
      ))}
    </div>
  ),
}));

const mockThemes = jest.fn();
const mockEntities = jest.fn();
const mockMemories = jest.fn();
const mockDetail = jest.fn();
jest.mock('../useMemoryMap', () => ({
  MIN_SEARCH_CHARS: 2,
  useMapThemes: () => mockThemes(),
  useThemeEntities: (...args: unknown[]) => mockEntities(...args),
  useEntityMemories: (...args: unknown[]) => mockMemories(...args),
  useMapMemory: (id: string | null) => mockDetail(id),
  useMapSearch: () => ({ data: undefined, isFetching: false }),
}));

const ok = (data: unknown) => ({
  data,
  isLoading: false,
  isError: false,
  error: null,
  refetch: jest.fn(),
});
const idle = { data: undefined, isLoading: false, isError: false, error: null, refetch: jest.fn() };

const THEMES = {
  updatedAt: null,
  themes: [
    {
      id: 'th-aaaaaaaaaa',
      name: 'Seaview',
      aliases: [],
      entities: 40,
      memories: 14620,
      firstSeen: '2025-12-01T00:00:00Z',
      lastSeen: '2026-11-30T00:00:00Z',
      top: [],
    },
    {
      id: 'th-bbbbbbbbbb',
      name: 'Vortex',
      aliases: [],
      entities: 12,
      memories: 9870,
      firstSeen: '2025-12-01T00:00:00Z',
      lastSeen: '2026-03-01T00:00:00Z',
      top: [],
    },
  ],
  links: [{ a: 'th-aaaaaaaaaa', b: 'th-bbbbbbbbbb', weight: 9 }],
  totalThemes: 2,
  memories: 30000,
  unthemed: { memories: 5510, entities: 90 },
  hubs: ['Ada Fox'],
};
const ENTITIES = {
  theme: { id: 'th-aaaaaaaaaa', name: 'Seaview', memories: 14620 },
  total: 40,
  nodes: [
    {
      id: 'e-mario',
      name: 'Mario Rossi',
      kind: 'person',
      mentions: 312,
      firstSeen: null,
      lastSeen: null,
    },
    {
      id: 'e-portale',
      name: 'Portale pazienti',
      kind: 'project',
      mentions: 288,
      firstSeen: null,
      lastSeen: null,
    },
  ],
  edges: [{ a: 'e-mario', b: 'e-portale', weight: 40 }],
};
const MEMORIES = {
  kind: 'person',
  total: 312,
  nextOffset: null,
  items: [
    {
      id: 'm-1',
      text: 'Mario Rossi ha approvato il piano di migrazione.',
      type: 'experience',
      at: '2026-11-18T15:40:00Z',
    },
    {
      id: 'm-2',
      text: 'Il rilascio del portale è fissato a metà dicembre.',
      type: 'world',
      at: '2026-11-30T11:05:00Z',
    },
  ],
};
const DETAIL: MemoryDetail = {
  id: 'm-1',
  text: 'Mario Rossi ha approvato il piano di migrazione.',
  type: 'experience',
  tags: [],
  invalidated: false,
  edited: false,
  redacted: false,
  at: '2026-11-18T15:40:00Z',
  removable: true,
  provenance: {
    kind: 'document',
    documentId: 'doc-1234567',
    context: null,
    retainedAt: '2026-11-18T15:40:00Z',
  },
  theme: { id: 'th-aaaaaaaaaa', name: 'Seaview' },
  entities: [
    { id: 'e-mario', name: 'Mario Rossi' },
    { id: 'e-portale', name: 'Portale pazienti' },
  ],
  related: [
    {
      id: 'm-2',
      text: 'Il rilascio del portale è fissato a metà dicembre.',
      type: 'world',
      at: '2026-11-30T11:05:00Z',
    },
  ],
};

const onAsk = jest.fn();

function renderMap(props: Partial<React.ComponentProps<typeof MemoryMapView>> = {}) {
  return render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
      <MemoryMapView
        range="all"
        type={null}
        removedIds={new Set()}
        fly={null}
        search={null}
        windowFrom={undefined}
        onAsk={onAsk}
        {...props}
      />
    </RecoilRoot>,
  );
}

beforeEach(() => {
  (globalThis as { __phone?: boolean }).__phone = false;
  mockThemes.mockReturnValue(ok(THEMES));
  mockEntities.mockImplementation((id: string | null) => (id == null ? idle : ok(ENTITIES)));
  mockMemories.mockImplementation((id: string | null) => (id == null ? idle : ok(MEMORIES)));
  mockDetail.mockImplementation((id: string | null) => (id == null ? idle : ok(DETAIL)));
});

describe('the memory map on a phone', () => {
  beforeEach(() => {
    (globalThis as { __phone?: boolean }).__phone = true;
  });

  it('shows the themes as a list and takes one tap to go into each level, down to a memory', () => {
    renderMap();

    expect(screen.queryByTestId('memory-map-canvas')).toBeNull();
    const themes = screen.getAllByTestId('memory-map-row');
    expect(themes.map((row) => row.getAttribute('data-kind'))).toEqual(['theme', 'theme', 'theme']);
    expect(within(themes[0]).getByText('Seaview')).toBeInTheDocument();
    expect(
      within(themes[0]).getByText('14,620 memories, 40 people and things'),
    ).toBeInTheDocument();
    expect(screen.getByText('No theme')).toBeInTheDocument();

    fireEvent.click(themes[0]);
    expect(mockEntities).toHaveBeenLastCalledWith('th-aaaaaaaaaa', 'all');
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'entities');
    const entities = screen.getAllByTestId('memory-map-row');
    expect(entities.map((row) => within(row).getByText(/Mario|Portale/).textContent)).toEqual([
      'Mario Rossi',
      'Portale pazienti',
    ]);

    expect(
      entities.map((row) =>
        within(row).getByTestId('memory-map-kind-glyph').getAttribute('data-kind'),
      ),
    ).toEqual(['person', 'project']);
    expect(within(entities[1]).getByText('Project, 288 memories')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('memory-map-kinds'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Person', 'Organisation', 'Place', 'Project', 'Other']);

    fireEvent.click(entities[0]);
    expect(mockMemories).toHaveBeenLastCalledWith('e-mario', 'all');
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'memories');

    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    expect(screen.getByTestId('memory-map-detail')).toBeInTheDocument();
    expect(screen.getByTestId('memory-detail-text')).toHaveTextContent('Mario Rossi ha approvato');
  });

  it('opens a theme on its most named entities and takes the next few on request, until there are no more', () => {
    const nodes = Array.from({ length: 150 }, (_, i) => ({
      id: `e${i}`,
      name: `Entity ${i}`,
      kind: 'other',
      mentions: 500 - i,
      firstSeen: null,
      lastSeen: null,
    }));
    mockEntities.mockImplementation((id: string | null) =>
      id == null ? idle : ok({ ...ENTITIES, total: 150, nodes, edges: [] }),
    );
    renderMap();
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);

    expect(screen.getAllByTestId('memory-map-row')).toHaveLength(ENTITIES_FIRST);
    expect(screen.getByTestId('memory-map-summary')).toHaveTextContent(
      `Showing the ${ENTITIES_FIRST} most named of 150`,
    );
    fireEvent.click(screen.getByTestId('memory-map-more'));
    expect(screen.getAllByTestId('memory-map-row')).toHaveLength(ENTITIES_FIRST + ENTITIES_MORE);
    fireEvent.click(screen.getByTestId('memory-map-more'));
    expect(screen.getAllByTestId('memory-map-row')).toHaveLength(150);
    expect(screen.queryByTestId('memory-map-more')).toBeNull();
  });

  it('goes back up through the path it came down', () => {
    renderMap();
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);

    const crumbs = screen.getAllByTestId('memory-map-crumb');
    expect(crumbs.map((c) => c.textContent)).toEqual(['All', 'Seaview', 'Mario Rossi']);
    fireEvent.click(crumbs[1]);
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'entities');
    fireEvent.click(screen.getAllByTestId('memory-map-crumb')[0]);
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'themes');
  });
});

describe('the memory map on a desktop', () => {
  it('says what the line between two islands means, and draws it', () => {
    renderMap();

    expect(screen.getByTestId('memory-map-themes-legend')).toHaveTextContent(
      'A line joins islands that share people or things: the thicker, the more they share.',
    );
  });

  it('names every shape in a legend of the entities, the map showing them', () => {
    renderMap();
    fireEvent.click(screen.getByTestId('memory-map-host'));
    act(() => screen.getByTestId('memory-map-host').focus());
    fireEvent.keyDown(screen.getByTestId('memory-map-host'), { key: 'Enter' });

    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'entities');
    expect(
      within(screen.getByTestId('memory-map-kinds'))
        .getAllByTestId('memory-map-kind-glyph')
        .map((glyph) => glyph.getAttribute('data-kind')),
    ).toEqual(['person', 'organisation', 'place', 'project', 'other']);
  });

  it('draws one canvas for the level and the same nodes are in the list beside it', () => {
    renderMap();

    expect(screen.getByTestId('memory-map-canvas')).toHaveAttribute('data-nodes', '3');
    fireEvent.click(screen.getByTestId('memory-map-as-list'));
    expect(screen.queryByTestId('memory-map-canvas')).toBeNull();
    expect(screen.getAllByTestId('memory-map-row')).toHaveLength(3);
    fireEvent.click(screen.getByTestId('memory-map-as-list'));
    expect(screen.getByTestId('memory-map-canvas')).toBeInTheDocument();
  });

  it('is walked and opened from the keyboard: arrows move, Enter goes in, Backspace comes out', () => {
    renderMap();
    const host = screen.getByTestId('memory-map-host');
    act(() => host.focus());

    expect(screen.getByTestId('memory-map-spoken')).toHaveTextContent(
      'Seaview. 14,620 memories, 40 people and things',
    );
    fireEvent.keyDown(host, { key: 'Enter' });
    expect(mockEntities).toHaveBeenLastCalledWith('th-aaaaaaaaaa', 'all');
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'entities');

    fireEvent.keyDown(host, { key: 'Backspace' });
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'themes');
  });

  it('keeps the zoom keys on the canvas from opening anything', () => {
    renderMap();
    fireEvent.keyDown(screen.getByTestId('memory-map-zoom-in'), { key: 'Enter' });
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'themes');
  });

  it('says how much of the archive the map shows, and which hubs it hides', () => {
    renderMap();

    expect(screen.getByTestId('memory-map-summary')).toHaveTextContent('2 themes, 30,000 memories');
    expect(screen.getByTestId('memory-map-hubs')).toHaveTextContent('Hidden: Ada Fox.');
  });

  it('asks for the window the person chose, and leaves out a theme with nothing named since', () => {
    renderMap({ range: 'days90', windowFrom: '2026-09-03' });
    fireEvent.click(screen.getByTestId('memory-map-as-list'));

    const names = screen.getAllByTestId('memory-map-row').map((row) => row.textContent);
    expect(names.some((name) => name?.includes('Vortex'))).toBe(false);
    expect(names.some((name) => name?.includes('Seaview'))).toBe(true);
    expect(screen.getByTestId('memory-map-summary')).toHaveTextContent('Last 90 days');
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    expect(mockEntities).toHaveBeenLastCalledWith('th-aaaaaaaaaa', 'days90');
  });

  it('is an empty state, not an empty canvas, before the cleanup has found themes', () => {
    mockThemes.mockReturnValue(
      ok({ ...THEMES, themes: [], totalThemes: 0, unthemed: null, memories: 0 }),
    );
    renderMap();

    expect(screen.getByText('The map is not ready yet')).toBeInTheDocument();
    expect(screen.queryByTestId('memory-map-canvas')).toBeNull();
  });

  it('says so, with a way to try again, when the map cannot be read', () => {
    const refetch = jest.fn();
    mockThemes.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 502 } },
      refetch,
    });
    renderMap();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
});

describe('a memory’s detail', () => {
  const open = () => {
    (globalThis as { __phone?: boolean }).__phone = true;
    const view = renderMap();
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    return view;
  };

  it('carries the words, kind, day, source, the people and things named, and the related memories', () => {
    open();
    const panel = screen.getByTestId('memory-map-detail');

    expect(within(panel).getByTestId('memory-detail-text')).toHaveTextContent(
      'piano di migrazione',
    );
    expect(within(panel).getAllByTestId('memory-type')[0]).toHaveTextContent('Experiences');
    expect(within(panel).getByTestId('memory-provenance')).toBeInTheDocument();
    expect(
      within(panel)
        .getAllByTestId('memory-detail-entity')
        .map((b) => b.textContent),
    ).toEqual(['Mario Rossi', 'Portale pazienti']);
    expect(within(panel).getByTestId('memory-detail-related')).toHaveTextContent(
      'Il rilascio del portale',
    );
  });

  it('removes through the page’s own confirmation, not on its own', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk.mock.calls[0][0]).toMatchObject({ id: 'm-1', removable: true });
  });

  it('offers no removal for a memory that is not the person’s to remove', () => {
    mockDetail.mockReturnValue(ok({ ...DETAIL, removable: false }));
    open();

    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('follows a related memory and a named entity', () => {
    open();
    fireEvent.click(screen.getByTestId('memory-detail-related'));
    expect(mockDetail).toHaveBeenLastCalledWith('m-2');

    fireEvent.click(screen.getAllByTestId('memory-detail-entity')[1]);
    expect(mockMemories).toHaveBeenLastCalledWith('e-portale', 'all');
    expect(screen.queryByTestId('memory-map-detail')).toBeNull();
  });

  it('closes with Escape and says a memory that is gone is gone', () => {
    mockDetail.mockReturnValue({ ...idle, isError: true });
    open();
    expect(screen.getByTestId('memory-detail-gone')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('memory-map-detail')).toBeNull();
  });

  it('drops a memory that was just removed from the map', () => {
    (globalThis as { __phone?: boolean }).__phone = true;
    renderMap({ removedIds: new Set(['m-1']) });
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);
    fireEvent.click(screen.getAllByTestId('memory-map-row')[0]);

    expect(screen.getAllByTestId('memory-map-row')).toHaveLength(1);
    expect(screen.getByTestId('memory-map-row')).toHaveTextContent('Il rilascio del portale');
  });
});

describe('a search result', () => {
  it('flies to the level that shows it, a memory with its detail open', () => {
    (globalThis as { __phone?: boolean }).__phone = true;
    const fly: MapFly = {
      kind: 'memory',
      memoryId: 'm-1',
      theme: { id: 'th-aaaaaaaaaa', name: 'Seaview' },
      entity: { id: 'e-mario', name: 'Mario Rossi' },
      nonce: 1,
    };
    renderMap({ fly });

    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'memories');
    expect(mockMemories).toHaveBeenLastCalledWith('e-mario', 'all');
    expect(screen.getByTestId('memory-map-detail')).toBeInTheDocument();
    expect(screen.getAllByTestId('memory-map-crumb').map((c) => c.textContent)).toEqual([
      'All',
      'Seaview',
      'Mario Rossi',
    ]);
  });

  it('flies to a theme with no entity, and to an entity of no theme under the grey island', () => {
    (globalThis as { __phone?: boolean }).__phone = true;
    const { rerender } = renderMap({
      fly: { kind: 'theme', theme: { id: 'th-bbbbbbbbbb', name: 'Vortex' }, nonce: 1 },
    });
    expect(screen.getByTestId('memory-map')).toHaveAttribute('data-level', 'entities');
    expect(mockEntities).toHaveBeenLastCalledWith('th-bbbbbbbbbb', 'all');

    rerender(
      <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
        <MemoryMapView
          range="all"
          type={null}
          removedIds={new Set()}
          fly={{
            kind: 'entity',
            theme: null,
            entity: { id: 'e-loose', name: 'Loose end' },
            nonce: 2,
          }}
          search={null}
          windowFrom={undefined}
          onAsk={onAsk}
        />
      </RecoilRoot>,
    );
    expect(screen.getAllByTestId('memory-map-crumb').map((c) => c.textContent)).toEqual([
      'All',
      'No theme',
      'Loose end',
    ]);
  });
});
