import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Connections from '../areas/Connections';
import type { AreaProps } from '../areas/types';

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

// Each tab's body is its own area, tested on its own: here it only says which one is mounted.
jest.mock('../areas/Connectors', () => ({
  __esModule: true,
  default: () => <p>{'connectors body'}</p>,
}));
jest.mock('../areas/Browsers', () => ({
  __esModule: true,
  default: () => <p>{'browsers body'}</p>,
}));
jest.mock('../areas/Machines', () => ({
  __esModule: true,
  default: () => <p>{'machines body'}</p>,
}));
jest.mock('../areas/Repositories', () => ({
  __esModule: true,
  default: () => <p>{'repositories body'}</p>,
}));
jest.mock('~/components/Connections/access/AccessTab', () => ({
  AccessTab: () => <p>{'access body'}</p>,
}));
jest.mock('~/components/Connections/access/api', () => ({
  ...jest.requireActual('~/components/Connections/access/api'),
  useAccess: () => ({ data: { rows: [{}, {}, {}] } }),
}));

let mockMachines: { isSuccess: boolean; isLoading: boolean; data?: { machines: unknown[] } };
jest.mock('../useAllMachines', () => ({ useAllMachines: () => mockMachines }));
jest.mock('../useBrowsers', () => ({
  useBrowsers: () => ({ data: { enabled: true, profiles: [{}, {}, {}] } }),
}));
const mockRepos = jest.fn();
jest.mock('../useRepos', () => ({ useRepos: (enabled: boolean) => mockRepos(enabled) }));

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const config = {
  servers: [
    { name: 'docs', transport: { kind: 'streamable-http', url: 'https://docs.example.com/mcp' } },
    { name: 'local', transport: { kind: 'stdio' } },
  ],
};

const open = (entry: string, tab?: string) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Where />
      <Connections {...({ state: { config }, tab } as unknown as AreaProps)} />
    </MemoryRouter>,
  );

const tabNames = () =>
  within(screen.getByRole('tablist'))
    .getAllByRole('tab')
    .map((t) => t.textContent);

beforeEach(() => {
  mockMachines = { isSuccess: true, isLoading: false, data: { machines: [{}, {}] } };
  mockRepos.mockReturnValue({ data: { enabled: true, repos: [{}, {}, {}, {}] } });
  location = '';
});

describe('the administrator’s Connections area', () => {
  it('has the person’s four tabs and the access tab in their order, each with its count, and opens on the first', () => {
    open('/settings?area=connections');
    expect(tabNames()).toEqual([
      'Connectors1',
      'Browsers3',
      'Machines2',
      'Repositories4',
      'Access3',
    ]);
    expect(screen.getByRole('tablist', { name: 'What is connected' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Connectors/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByText('connectors body')).toBeTruthy();
  });

  it('opens the tab ?tab= names, and moves between tabs in the address', () => {
    open('/settings?area=connections&tab=machines');
    expect(screen.getByText('machines body')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Repositories/ }));
    expect(screen.getByText('repositories body')).toBeTruthy();
    expect(location).toBe('/settings?area=connections&tab=repositories');
  });

  it.each(['connectors', 'browsers', 'machines', 'repositories', 'access'])(
    'opens the %s tab for the old address of the area that became it, and keeps what the wizards and GitHub’s return carried',
    (old) => {
      open(`/settings?area=${old}&server=docs&github=installed`, old);
      expect(screen.getByText(`${old} body`)).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: /Machines/ }));
      expect(location).toBe('/settings?area=connections&server=docs&github=installed&tab=machines');
    },
  );

  it('does not offer Machines to someone the head refuses them to, and opens the first tab for it', () => {
    mockMachines = { isSuccess: false, isLoading: false };
    open('/settings?area=machines', 'machines');
    expect(tabNames()).toEqual(['Connectors1', 'Browsers3', 'Repositories4', 'Access3']);
    expect(screen.getByText('connectors body')).toBeTruthy();
  });

  it('keeps the machines tab it was asked for while the head is still answering', () => {
    mockMachines = { isSuccess: false, isLoading: true };
    open('/settings?area=machines', 'machines');
    expect(screen.getByText('machines body')).toBeTruthy();
  });

  it('draws a wizard in place of the tabs, as the areas always did', () => {
    open('/settings?area=connections&tab=connectors&add=supported&step=choose');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByText('connectors body')).toBeTruthy();
  });

  it('does not read the repositories on its own while that tab is open, so that the install return can forget its cached answer first', () => {
    open('/settings?area=connections&tab=repositories');
    expect(mockRepos).toHaveBeenLastCalledWith(false);
  });
});
