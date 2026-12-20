import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TSkillSummary } from 'librechat-data-provider';
import { makeWorld, pageSkills, answer } from 'test/skillsLibrary';
import type { World } from 'test/skillsLibrary';
import SkillsSidePanel from '../SkillsSidePanel';
import type { Origin, Reach } from '../../library/model';

const mockFetchNextPage = jest.fn();
let mockSkills: TSkillSummary[] = [];
const mockUseNavScrolling = jest.fn((_options?: object) => ({
  containerRef: { current: null },
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => true,
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: { sidebarExpanded: {} },
}));

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_m: string, name: string) => String(values?.[name] ?? ''),
      ) ?? key,
    useDebounce: (value: string) => value,
    useNavScrolling: (options: object) => mockUseNavScrolling(options),
    useHasAccess: () => true,
  };
});

jest.mock('~/data-provider', () => ({
  useSkillsInfiniteQuery: () => ({
    data: { pages: [{ skills: mockSkills, has_more: false }] },
    isFetchingNextPage: false,
    fetchNextPage: mockFetchNextPage,
    isLoading: false,
  }),
}));

jest.mock('~/components/ui', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react');
  const PanelContent = ReactModule.forwardRef<HTMLDivElement, { children?: React.ReactNode }>(
    ({ children }, ref) => <div ref={ref}>{children}</div>,
  );
  return { PanelContent };
});

jest.mock('../FilterSkills', () => ({
  __esModule: true,
  default: () => <div />,
}));

/** A row as the list draws it: the name, and what the real `RowMeta` says under it. */
jest.mock('../../lists/SkillListItem', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { RowMeta } = require('../../library/RowMeta');
  return {
    __esModule: true,
    default: ({ skill, origin, reach }: { skill: TSkillSummary; origin: Origin; reach: Reach }) => (
      <li aria-label={skill.name}>
        <span>{skill.name}</span>
        <RowMeta origin={origin} reach={reach} />
      </li>
    ),
  };
});

let world: World;
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (url: string) => mockAnswer('GET', url),
    post: (url: string, body: never) => mockAnswer('POST', url, body),
  },
}));
const mockAnswer = (method: string, url: string, body?: never) => answer(world, method, url, body);

function renderPanel(path = '/skills') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <SkillsSidePanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** What each chip of a group says: the words beside its radio. */
const chips = (group: HTMLElement) =>
  within(group)
    .getAllByRole('radio')
    .map((radio) => radio.closest('label')?.textContent);

const names = () => screen.getAllByRole('listitem').map((row) => row.getAttribute('aria-label'));
const origin = (label: string) =>
  within(screen.getByRole('radiogroup', { name: 'Where the skills come from' })).getByRole(
    'radio',
    {
      name: label,
    },
  );
const destination = (label: string) =>
  within(screen.getByRole('radiogroup', { name: 'Where the skills arrive' })).getByRole('radio', {
    name: label,
  });

describe('the Skills page’s list', () => {
  beforeEach(() => {
    (globalThis as { __lang?: string }).__lang = 'en';
    world = makeWorld();
    mockSkills = pageSkills();
    jest.clearAllMocks();
  });

  it('lists everything that reaches the person, theirs first, with the origin and where it arrives', async () => {
    renderPanel();
    await waitFor(() =>
      expect(screen.getByLabelText('paying-f24-from-fiscozen')).toHaveTextContent('Voice Vera'),
    );

    expect(names()).toEqual([
      'paying-f24-from-fiscozen',
      'speeding-up-slow-ci',
      'drafting-gmail-replies',
      'wrangler',
      'our-release-notes',
      'filing-linear-issues',
      'proposing-transcript-actions',
      'opening-a-pull-request',
    ]);
    const row = (name: string) => screen.getByLabelText(name);
    expect(row('paying-f24-from-fiscozen')).toHaveTextContent('Yours');
    expect(row('speeding-up-slow-ci')).toHaveTextContent("Your agents'");
    expect(row('speeding-up-slow-ci')).toHaveTextContent('Machine agents · only on devbox');
    expect(row('drafting-gmail-replies')).toHaveTextContent('Learned from a chat');
    expect(row('wrangler')).toHaveTextContent('External · cloudflare');
    expect(row('wrangler')).toHaveTextContent('Machine agents');
    expect(row('our-release-notes')).toHaveTextContent('Team');
    expect(row('filing-linear-issues')).toHaveTextContent('Product');
    expect(row('filing-linear-issues')).toHaveTextContent('Voices and machine agents');
    expect(row('opening-a-pull-request')).toHaveTextContent('Machine agents');
  });

  it('filters by origin, each of the seven', async () => {
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    expect(chips(screen.getByRole('radiogroup', { name: 'Where the skills come from' }))).toEqual([
      'All',
      'Yours',
      "Your agents'",
      'Learned',
      'Team',
      'Product',
      'External',
    ]);

    const expected: Array<[string, string[]]> = [
      ['Yours', ['paying-f24-from-fiscozen']],
      ["Your agents'", ['speeding-up-slow-ci']],
      ['Learned', ['drafting-gmail-replies']],
      ['Team', ['our-release-notes']],
      [
        'Product',
        ['filing-linear-issues', 'proposing-transcript-actions', 'opening-a-pull-request'],
      ],
      ['External', ['wrangler']],
    ];
    for (const [label, rows] of expected) {
      fireEvent.click(origin(label));
      expect(origin(label)).toBeChecked();
      expect(names()).toEqual(rows);
    }
    fireEvent.click(origin('All'));
    expect(names()).toHaveLength(8);
  });

  it('filters by destination: voices, coding agents, and one per machine of the person', async () => {
    renderPanel();
    await waitFor(() => expect(destination('devbox')).toBeInTheDocument());
    expect(chips(screen.getByRole('radiogroup', { name: 'Where the skills arrive' }))).toEqual([
      'Everywhere',
      'Voices',
      'Machine agents',
      'devbox',
      'portatile',
    ]);

    fireEvent.click(destination('Voices'));
    expect(names()).toEqual([
      'paying-f24-from-fiscozen',
      'drafting-gmail-replies',
      'our-release-notes',
      'filing-linear-issues',
      'proposing-transcript-actions',
    ]);

    fireEvent.click(destination('Machine agents'));
    expect(names()).toEqual([
      'speeding-up-slow-ci',
      'wrangler',
      'filing-linear-issues',
      'opening-a-pull-request',
    ]);

    // devbox gets the skill that names it and the ones that go to every machine; portatile only the latter.
    fireEvent.click(destination('devbox'));
    expect(names()).toContain('speeding-up-slow-ci');
    fireEvent.click(destination('portatile'));
    expect(names()).not.toContain('speeding-up-slow-ci');
    expect(names()).toContain('wrangler');

    fireEvent.click(destination('Everywhere'));
    expect(names()).toHaveLength(8);
  });

  it('combines the two filters and says so when nothing is left', async () => {
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    fireEvent.click(origin('Team'));
    fireEvent.click(destination('Machine agents'));
    expect(screen.getByText('No skill matches these filters.')).toBeInTheDocument();
  });

  it('pins the always-on rules at the top, with a badge counting the proposals that wait', async () => {
    renderPanel();
    const pinned = await screen.findByRole('link', { name: /Always-on rules/ });
    expect(pinned).toHaveAttribute('href', '/skills/rules');
    await waitFor(() =>
      expect(within(pinned).getByTestId('rules-badge')).toHaveTextContent('1 proposal'),
    );
    // The pinned entry comes before the list and is not one of its rows.
    expect(
      pinned.compareDocumentPosition(screen.getByLabelText('paying-f24-from-fiscozen')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(pinned).not.toHaveAttribute('aria-current');
  });

  it('counts several proposals, shows no badge for none, and marks the entry when the rules are open', async () => {
    world.proposals = [
      ...world.proposals,
      { ...world.proposals[0], id: 'ba9876543210' },
      { ...world.proposals[0], id: 'ba9876543211', state: 'refused' },
    ];
    const { unmount } = renderPanel('/skills/rules');
    const pinned = await screen.findByRole('link', { name: /Always-on rules/ });
    expect(pinned).toHaveAttribute('aria-current', 'page');
    await waitFor(() =>
      expect(within(pinned).getByTestId('rules-badge')).toHaveTextContent('2 proposals'),
    );
    unmount();

    world.proposals = [];
    renderPanel();
    const bare = await screen.findByRole('link', { name: /Always-on rules/ });
    await waitFor(() =>
      expect(world.calls.some((call) => call.url.includes('state=open'))).toBe(true),
    );
    expect(within(bare).queryByTestId('rules-badge')).not.toBeInTheDocument();
  });

  it('is the list it was where the library is not on: no pinned rules, every row still told by its origin', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 404, message: 'not found' };
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    await waitFor(() =>
      expect(world.calls.some((call) => call.url === '/api/tenant/library/skills')).toBe(true),
    );
    expect(screen.queryByRole('link', { name: /Always-on rules/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('our-release-notes')).toHaveTextContent('Team');
  });

  it('has real radios: one group stops at a single tab stop and the arrows move the choice', async () => {
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    const group = screen.getByRole('radiogroup', { name: 'Where the skills come from' });
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios.every((radio) => radio.type === 'radio')).toBe(true);
    // One name for the group, so the browser gives it one tab stop and the arrow keys.
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
    expect(radios[0].name).not.toBe('');
    expect(radios[0]).toBeChecked();
  });

  it('says the skills service could not be reached, shows no origin or destination, disables the filters and keeps the rules entry in an error state', async () => {
    world.failures['GET /api/tenant/library/skills'] = {
      status: 502,
      message: 'the skills service is not answering',
    };
    renderPanel();
    expect(await screen.findByText(/The skills service could not be reached/)).toBeInTheDocument();
    // Every skill is still listed, in the order the page gave, with nothing said of where it comes from or goes.
    expect(names()).toEqual(pageSkills().map((skill) => skill.name));
    for (const row of screen.getAllByRole('listitem')) {
      expect(row.textContent).toBe(row.getAttribute('aria-label'));
    }
    // The filters would filter on values nobody has: they are off.
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).toBeDisabled();
    }
    expect(origin('All')).toBeChecked();
    // The rules are still one click away, and say the service is down instead of counting proposals.
    const pinned = screen.getByRole('link', { name: /Always-on rules/ });
    expect(pinned).toHaveTextContent('Unreachable');
    expect(within(pinned).queryByTestId('rules-badge')).not.toBeInTheDocument();
  });

  it('comes back when the service answers again, from the notice’s Try again', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 502, message: 'down' };
    renderPanel();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    delete world.failures['GET /api/tenant/library/skills'];
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByText(/could not be reached/)).not.toBeInTheDocument());
    expect(screen.getByLabelText('paying-f24-from-fiscozen')).toHaveTextContent('Yours');
    expect(origin('Team')).toBeEnabled();
    expect(screen.getByRole('link', { name: /Always-on rules/ })).not.toHaveTextContent(
      'Unreachable',
    );
  });

  it('is not an outage when the library is simply not on: no notice, no error state', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 404, message: 'not found' };
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    await waitFor(() =>
      expect(world.calls.some((call) => call.url === '/api/tenant/library/skills')).toBe(true),
    );
    expect(screen.queryByText(/could not be reached/)).not.toBeInTheDocument();
    expect(origin('Team')).toBeEnabled();
  });

  it('speaks Italian: the filters and the pinned entry', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    renderPanel();
    await screen.findByRole('link', { name: /Regole sempre attive/ });
    expect(chips(screen.getByRole('radiogroup', { name: 'Da dove arrivano le skill' }))).toEqual([
      'Tutte',
      'Tue',
      'Dei tuoi agenti',
      'Imparate',
      'Team',
      'Prodotto',
      'Esterne',
    ]);
    expect(
      chips(screen.getByRole('radiogroup', { name: 'Dove arrivano le skill' })).slice(0, 3),
    ).toEqual(['Ovunque', 'Voci', 'Agenti delle macchine']);
  });

  it('keeps no heading and keeps paging whatever the filter', () => {
    renderPanel();
    expect(screen.queryByText('com_ui_my_skills')).not.toBeInTheDocument();
    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );
  });
});
