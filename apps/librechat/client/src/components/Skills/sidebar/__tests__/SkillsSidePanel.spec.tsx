import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TSkillSummary } from 'librechat-data-provider';
import { makeWorld, pageSkills, answer } from 'test/skillsLibrary';
import type { World } from 'test/skillsLibrary';
import SkillsSidePanel from '../SkillsSidePanel';

const mockFetchNextPage = jest.fn();
let mockSkills: TSkillSummary[] = [];
let mockLoading = false;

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
  };
});

let mockHasService = true;
let mockListError = false;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { teamSkillsEnabled: mockHasService } }),
  useSkillsInfiniteQuery: () => ({
    data: mockLoading ? undefined : { pages: [{ skills: mockSkills, has_more: false }] },
    isFetchingNextPage: false,
    fetchNextPage: mockFetchNextPage,
    isLoading: mockLoading,
    isError: mockListError,
  }),
}));

jest.mock('~/components/ui', () => ({
  PanelContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ListLoading: () => <div role="status" />,
}));

jest.mock('../FilterSkills', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('../../lists/SkillListItem', () => ({
  __esModule: true,
  default: ({ skill }: { skill: TSkillSummary }) => <li aria-label={skill.name}>{skill.name}</li>,
}));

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

const names = () => screen.queryAllByRole('listitem').map((row) => row.getAttribute('aria-label'));
const captions = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
const inSection = (caption: RegExp) =>
  within(screen.getByRole('region', { name: caption }))
    .queryAllByRole('listitem')
    .map((row) => row.getAttribute('aria-label'));
const destination = () => screen.getByRole('combobox', { name: 'Where the skills arrive' });
const rulesLink = () => screen.getByRole('link', { name: /Always-on rules/ });

describe('the Skills panel', () => {
  beforeEach(() => {
    (globalThis as { __lang?: string }).__lang = 'en';
    world = makeWorld();
    mockSkills = pageSkills();
    mockLoading = false;
    mockHasService = true;
    mockListError = false;
    jest.clearAllMocks();
  });

  it('draws the captions and the rules entry on the first frame, then fills counts and rows', async () => {
    renderPanel();
    expect(captions()).toEqual([
      'Always on',
      'Yours',
      'From your coding tools',
      'Learned',
      'Team',
      'Product',
      'External',
    ]);
    expect(rulesLink()).toHaveAttribute('href', '/skills/rules');
    expect(names()).toEqual([]);

    await waitFor(() => expect(names()).toHaveLength(8));
    expect(captions()).toEqual([
      'Always on',
      'Yours · 1',
      'From your coding tools · 1',
      'Learned · 1',
      'Team · 1',
      'Product · 3',
      'External · 1',
    ]);
    expect(inSection(/^Yours/)).toEqual(['paying-f24-from-fiscozen']);
    expect(inSection(/^External/)).toEqual(['wrangler']);
  });

  it('says what the rules hold, their size against the limit and the proposals that wait', async () => {
    renderPanel();
    await waitFor(() => expect(rulesLink()).toHaveTextContent('5,900 of 8,000 tokens'));
    expect(rulesLink()).toHaveTextContent('Who you are, rules and how to write');
    expect(within(rulesLink()).getByTestId('rules-badge')).toHaveTextContent('1 proposal');
  });

  it('filters by one destination: voices, coding agents or one machine', async () => {
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    await waitFor(() =>
      expect(
        within(destination())
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual(['Everywhere', 'Voices', 'Coding tools', 'devbox', 'portatile']),
    );

    fireEvent.change(destination(), { target: { value: 'machine:portatile' } });
    expect(names()).toContain('wrangler');
    expect(names()).not.toContain('speeding-up-slow-ci');
    expect(captions()).toContain('From your coding tools · 0');

    fireEvent.change(destination(), { target: { value: 'everywhere' } });
    expect(names()).toHaveLength(8);
  });

  it('keeps one plain list and the rules entry when the skills service is down, and comes back', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 502, message: 'down' };
    renderPanel();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(names()).toEqual(pageSkills().map((skill) => skill.name));
    expect(captions()).toEqual(['Always on']);
    expect(destination()).toBeDisabled();
    expect(rulesLink()).toHaveTextContent('Unreachable');

    delete world.failures['GET /api/tenant/library/skills'];
    fireEvent.click(retry);
    await waitFor(() => expect(captions()).toContain('Yours · 1'));
  });

  it('says a skill list that failed, with no count of nothing', async () => {
    mockSkills = [];
    mockListError = true;
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load skills');
    await waitFor(() => expect(rulesLink()).toHaveTextContent('5,900'));
    expect(captions()).toContain('Yours');
    expect(captions()).not.toContain('Yours · 0');
  });

  it('draws no rules entry where there is no skills service, not even while loading', () => {
    mockHasService = false;
    renderPanel();
    expect(screen.queryByRole('link', { name: /Always-on rules/ })).not.toBeInTheDocument();
  });

  it('draws no rules entry where the library is not on', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 404, message: 'not found' };
    renderPanel();
    await waitFor(() => expect(names()).toHaveLength(8));
    expect(screen.queryByRole('link', { name: /Always-on rules/ })).not.toBeInTheDocument();
  });
});
