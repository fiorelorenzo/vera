import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { BrowsersTable } from '../browsers/BrowsersTable';
import type { BrowserProfile } from '../useBrowsers';

jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({
    'lorenzo@example.com': { name: 'Lorenzo', avatar: null },
    'giulia@example.com': { name: 'Giulia', avatar: '/images/g/avatar.png' },
  }),
}));
jest.mock('../useBrowsers', () => ({
  useRefreshAccounts: () => ({ mutate: jest.fn() }),
  useUpdateBrowser: () => ({ mutate: jest.fn(), isLoading: false, isError: false, error: null }),
  useRemoveBrowser: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useRenameBrowser: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
}));
jest.mock('../useTenantSettings', () => ({ problemText: () => '' }));
jest.mock('~/components/Logo', () => ({ Logo: () => null }));
jest.mock('../browsers/ImportCookiesDialog', () => ({ ImportCookiesDialog: () => null }));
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
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const make = (name: string, owner: string, over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name,
  owner,
  mine: owner === 'lorenzo@example.com',
  state: 'down',
  mounted: true,
  voices: ['vera'],
  createdHere: true,
  label: null,
  mountLabel: null,
  removable: false,
  accounts: [],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

const PROFILES = [
  make('personal', 'lorenzo@example.com'),
  make('seaview', 'lorenzo@example.com'),
  make('accounts', 'giulia@example.com'),
];

const draw = (admin: boolean, profiles = PROFILES) =>
  render(
    <MemoryRouter>
      <BrowsersTable
        profiles={profiles}
        admin={admin}
        canGive
        owners={['giulia@example.com', 'lorenzo@example.com']}
        voices={[{ id: 'vera', label: 'Vera' }]}
        voiceNames={{ vera: 'Vera' }}
        me="lorenzo@example.com"
        onJob={jest.fn()}
      />
    </MemoryRouter>,
  );

const names = () =>
  screen
    .getAllByRole('row')
    .map((row) => row.getAttribute('data-testid'))
    .filter((id): id is string => id !== null && id.startsWith('browser-'));

describe('the administrator’s table', () => {
  it('has an owner column and shows each owner as a person, with an avatar where they set one', () => {
    draw(true);
    const grid = screen.getByTestId('browsers-grid');
    expect(within(grid).getByRole('columnheader', { name: 'Owner' })).toBeTruthy();
    const row = screen.getByTestId('browser-accounts');
    expect(within(row).getByText('Giulia')).toBeTruthy();
    expect(within(row).getByTestId('person-mark').dataset.person).toBe('avatar');
    expect(within(screen.getByTestId('browser-personal')).getByText('Lorenzo (you)')).toBeTruthy();
  });

  it('filters by person, with the count of each, and back to everyone', () => {
    draw(true);
    const filter = screen.getByRole('radiogroup', { name: 'Show the browsers of' });
    expect(within(filter).getByText('All 3')).toBeTruthy();
    expect(within(filter).getByText('Giulia 1')).toBeTruthy();
    fireEvent.click(within(filter).getByRole('radio', { name: 'Giulia 1' }));
    expect(names()).toEqual(['browser-accounts']);
    fireEvent.click(within(filter).getByRole('radio', { name: 'Lorenzo 2' }));
    expect(names()).toEqual(['browser-personal', 'browser-seaview']);
    fireEvent.click(within(filter).getByRole('radio', { name: 'All 3' }));
    expect(names()).toHaveLength(3);
  });

  it('offers no filter when there is one person only', () => {
    draw(true, PROFILES.slice(0, 2));
    expect(screen.queryByRole('radiogroup', { name: 'Show the browsers of' })).toBeNull();
  });

  it('names the voices that use a browser, by their names', () => {
    draw(true);
    expect(within(screen.getByTestId('browser-personal')).getByText('Vera')).toBeTruthy();
  });
});

describe('a person’s own table', () => {
  it('is the same rows without the owner column and without a filter', () => {
    draw(false, PROFILES.slice(0, 2));
    const grid = screen.getByTestId('browsers-grid');
    expect(within(grid).queryByRole('columnheader', { name: 'Owner' })).toBeNull();
    expect(within(grid).getByRole('columnheader', { name: 'Used by' })).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'Show the browsers of' })).toBeNull();
    expect(names()).toEqual(['browser-personal', 'browser-seaview']);
  });

  it('opens the full-control block of a browser from its Manage', () => {
    draw(false, PROFILES.slice(0, 1));
    fireEvent.keyDown(screen.getByTestId('browser-menu-personal'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('browser-menu-personal-manage'));
    expect(screen.getByTestId('browser-personal-command').textContent).toBe(
      'vera browser url personal',
    );
  });
});
