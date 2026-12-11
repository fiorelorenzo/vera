import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Connectors from '../areas/Connectors';
import { EMPTY_STAGED } from '../ops';
import { isHeadConnector } from '../labels';
import type { AreaProps } from '../areas/types';
import type { SettingsState } from '../types';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('../useLinkedAccounts', () => ({
  useLinkedAccounts: () => ({ data: undefined, isError: false, error: null }),
}));

const linear = {
  name: 'linear',
  title: 'Linear',
  transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
  auth: { kind: 'oauth' },
};
const stub = { name: 'ana-notes', owner: 'ana@example.com', personal: true };
const other = { name: 'ben-crm', owner: 'ben@example.com', personal: true };

const props = (personal?: SettingsState['personal']): AreaProps => ({
  schema: {},
  state: {
    revision: 'r1',
    config: {
      voices: [],
      servers: [linear, stub, other],
      roles: [],
      credentials: {},
    },
    credentials: [],
    jobs: [],
    capabilities: ['settings.read', 'settings.write'],
    personal,
  },
  staged: EMPTY_STAGED,
  lang: 'en',
  canWrite: true,
  catalog: { servers: {}, own: {} },
  onChange: jest.fn(),
  onFile: jest.fn(),
  onJob: jest.fn(),
});

const setup = (area: AreaProps) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/?area=connectors']}>
        <Connectors {...area} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('the connectors people added for themselves, seen by an administrator', () => {
  it('lists each by name and owner, with no control and no row to open', () => {
    setup(
      props([
        { name: 'ana-notes', owner: 'ana@example.com' },
        { name: 'ben-crm', owner: 'ben@example.com' },
      ]),
    );
    const grid = screen.getByTestId('personal-connectors-grid');
    expect(within(grid).getByText('Ana Notes')).toBeTruthy();
    expect(within(grid).getByText('ana@example.com')).toBeTruthy();
    expect(within(grid).getByText('Ben CRM')).toBeTruthy();
    expect(within(grid).getByText('ben@example.com')).toBeTruthy();
    expect(within(grid).queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByText(/cannot use, test, edit or remove them/)).toBeTruthy();
  });

  it('never puts a stub in the grid of the installation’s own connectors', () => {
    setup(props([{ name: 'ana-notes', owner: 'ana@example.com' }]));
    const mine = screen.getByTestId('connectors-grid');
    expect(within(mine).getByText('Linear')).toBeTruthy();
    expect(within(mine).queryByText('Ana Notes')).toBeNull();
    expect(within(mine).queryByText('Ben CRM')).toBeNull();
  });

  it('shows no block when the list is empty or absent', () => {
    const first = setup(props([]));
    expect(screen.queryByTestId('personal-connectors-grid')).toBeNull();
    first.unmount();
    setup(props(undefined));
    expect(screen.queryByTestId('personal-connectors-grid')).toBeNull();
  });

  it("sends the reader's own to the Connections page instead of listing them as somebody else's", () => {
    setup(
      props([
        { name: 'ana-notes', owner: 'ana@example.com', mine: true },
        { name: 'ana-crm', owner: 'ana@example.com', mine: true },
        { name: 'ben-crm', owner: 'ben@example.com' },
      ]),
    );
    const grid = screen.getByTestId('personal-connectors-grid');
    expect(within(grid).queryByText('Ana Notes')).toBeNull();
    expect(within(grid).getByText('Ben CRM')).toBeTruthy();
    expect(screen.getByText(/2 connectors of your own are on your Connections page/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Connections' }).getAttribute('href')).toBe(
      '/settings?area=my-connections',
    );
  });

  it('draws no grid when every personal connector is the reader’s own', () => {
    setup(props([{ name: 'ana-notes', owner: 'ana@example.com', mine: true }]));
    expect(screen.queryByTestId('personal-connectors-grid')).toBeNull();
    expect(screen.getByText(/One connector of your own/)).toBeTruthy();
  });

  it('is not a connector an administrator manages', () => {
    expect(isHeadConnector(stub)).toBe(false);
    expect(isHeadConnector({ ...stub, transport: linear.transport })).toBe(false);
    expect(isHeadConnector(linear)).toBe(true);
  });
});
