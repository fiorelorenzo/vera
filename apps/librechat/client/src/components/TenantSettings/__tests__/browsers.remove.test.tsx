import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { RemoveProfileDialog } from '../browsers/RemoveProfileDialog';
import type { BrowserProfile } from '../useBrowsers';

const mockRemove = { mutate: jest.fn(), isLoading: false, error: null as unknown };
jest.mock('../useBrowsers', () => ({ useRemoveBrowser: () => mockRemove }));
jest.mock('../useTenantSettings', () => ({
  problemText: (err: unknown) => (err as { message?: string } | null)?.message ?? '',
}));
jest.mock('~/components/Logo', () => ({ Logo: () => null }));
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

const profile = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'support',
  owner: null,
  mine: true,
  state: 'down',
  mounted: false,
  createdHere: true,
  label: null,
  mountLabel: null,
  removable: true,
  accounts: [
    { label: 'Google (team@example.com)', host: 'google.com' },
    { label: 'Linear', host: null },
  ],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

describe('RemoveProfileDialog', () => {
  beforeEach(() => {
    mockRemove.mutate.mockReset();
    mockRemove.error = null;
  });

  it('names every site the profile is signed in to before it removes anything', () => {
    render(<RemoveProfileDialog profile={profile()} onClose={jest.fn()} />);
    expect(screen.getByText('Remove support?')).toBeTruthy();
    expect(screen.getByText('Google (team@example.com)')).toBeTruthy();
    expect(screen.getByText('Linear')).toBeTruthy();
    expect(mockRemove.mutate).not.toHaveBeenCalled();
  });

  it('says so when the profile is signed in to nothing', () => {
    render(<RemoveProfileDialog profile={profile({ accounts: [] })} onClose={jest.fn()} />);
    expect(screen.getByText('It is not signed in to any site yet.')).toBeTruthy();
  });

  it('removes the profile by its name when confirmed, and closes once the service has done it', () => {
    const onClose = jest.fn();
    mockRemove.mutate.mockImplementation((_name: string, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    render(<RemoveProfileDialog profile={profile()} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove browser' }));
    expect(mockRemove.mutate).toHaveBeenCalledWith('support', expect.anything());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the service's refusal in its own words and stays open", () => {
    const onClose = jest.fn();
    mockRemove.error = { message: 'the connector browser-shop uses this profile' };
    render(<RemoveProfileDialog profile={profile()} onClose={onClose} />);
    expect(screen.getByText('the connector browser-shop uses this profile')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
