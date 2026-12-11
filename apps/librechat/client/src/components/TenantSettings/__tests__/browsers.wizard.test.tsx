import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ProfileWizard } from '../browsers/ProfileWizard';
import type { BrowserProfile } from '../useBrowsers';

const mockRemove = { mutate: jest.fn(), isLoading: false, error: null as unknown };
const mockCreate = { mutate: jest.fn(), isLoading: false };
const mockRefresh = { mutate: jest.fn(), isLoading: false, data: undefined as unknown };
const mockConfirm = { mutate: jest.fn(), isLoading: false, error: null as unknown };
let mockProfiles: BrowserProfile[] = [];

jest.mock('../useBrowsers', () => ({
  useBrowsers: () => ({ data: { enabled: true, canCreate: true, profiles: mockProfiles } }),
  useRemoveBrowser: () => mockRemove,
  useCreateBrowser: () => mockCreate,
  useRefreshAccounts: () => mockRefresh,
  useConfirmAccount: () => mockConfirm,
}));
jest.mock('../useTenantSettings', () => ({
  problemText: (err: unknown) => (err as { message?: string } | null)?.message ?? '',
}));
jest.mock('~/components/Logo', () => ({ Logo: () => null }));
jest.mock('~/components/Chat/BrowserPanel/ScreenView', () => ({
  __esModule: true,
  default: ({ page, profile }: { page?: string; profile: string }) => (
    <div data-testid="screen" data-page={page} data-profile={profile} />
  ),
}));
jest.mock('../browsers/ImportCookiesDialog', () => ({ ImportCookiesDialog: () => null }));
jest.mock('../usePeople', () => ({ usePeopleProfiles: () => ({}) }));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useAuthContext: () => ({ user: { email: 'Admin@Example.com' } }),
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const made = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'work-google',
  owner: null,
  mine: true,
  state: 'up',
  mounted: false,
  createdHere: true,
  removable: true,
  accounts: [],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.search}</output>;
}
const open = (search: string, owners?: string[]) =>
  render(
    <MemoryRouter initialEntries={[`/d/settings?area=browsers&${search}`]}>
      <ProfileWizard owners={owners} />
      <Where />
    </MemoryRouter>,
  );

describe('ProfileWizard', () => {
  beforeEach(() => {
    mockProfiles = [made()];
    for (const m of [mockRemove, mockCreate, mockRefresh, mockConfirm]) m.mutate.mockReset();
  });

  it('refuses a name that is already a browser, before anything is made', () => {
    open('add=profile&step=sites&name=Work%20Google&site=google.com');
    expect(
      screen.getByText('A browser with this name already exists. Choose another name.'),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('creates nothing on the first step: cancelling there just leaves', () => {
    open('add=profile&step=sites&name=Work%20Google&site=google.com');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockCreate.mutate).not.toHaveBeenCalled();
    expect(mockRemove.mutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('where').textContent).not.toContain('add=profile');
  });

  it('makes the profile when the person leaves step one, and resumes on the sign-in step', () => {
    mockProfiles = [];
    mockCreate.mutate.mockImplementation(
      (_body: unknown, opts: { onSuccess: (p: unknown) => void }) =>
        opts.onSuccess({ name: 'work-google' }),
    );
    open('add=profile&step=sites&name=Work%20Google&site=google.com');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(mockCreate.mutate).toHaveBeenCalledWith({ name: 'work-google' }, expect.anything());
    const where = screen.getByTestId('where').textContent ?? '';
    expect(where).toContain('step=sign-in');
    expect(where).toContain('profile=work-google');
    expect(where).toContain('fresh=1');
  });

  it('asks an administrator whose the browser is, and makes it for the person chosen', () => {
    mockProfiles = [];
    mockCreate.mutate.mockImplementation(
      (_body: unknown, opts: { onSuccess: (p: unknown) => void }) =>
        opts.onSuccess({ name: 'accounts' }),
    );
    open('add=profile&step=sites&name=Accounts&site=google.com', [
      'admin@example.com',
      'giulia@example.com',
    ]);
    const owner = screen.getByRole('group', { name: 'Owner' });
    // The person who is making it is the default, and is not sent: the service gives it to the caller.
    expect(
      (within(owner).getByRole('radio', { name: /admin@example.com/ }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(within(owner).getByRole('radio', { name: /giulia@example.com/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(mockCreate.mutate).toHaveBeenCalledWith(
      { name: 'accounts', owner: 'giulia@example.com' },
      expect.anything(),
    );
  });

  it('does not ask a person who makes their own browser whose it is', () => {
    open('add=profile&step=sites&name=Accounts&site=google.com');
    expect(screen.queryByRole('group', { name: 'Owner' })).toBeNull();
  });

  it('offers to remove the browser it made when cancelled on a later step, and removes it by name', () => {
    mockRemove.mutate.mockImplementation((_name: string, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    open('add=profile&step=sign-in&site=google.com&profile=work-google&fresh=1');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockRemove.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove the browser' }));
    expect(mockRemove.mutate).toHaveBeenCalledWith('work-google', expect.anything());
    expect(screen.getByTestId('where').textContent).not.toContain('add=profile');
  });

  it('keeps the browser when the person says so, and never offers removal of one it was only opened on', () => {
    open('add=profile&step=sign-in&site=google.com&profile=work-google&fresh=1');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(mockRemove.mutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('where').textContent).not.toContain('add=profile');
  });

  it("opens the screen on the site's own sign-in page and holds Next until it is done", () => {
    open('add=profile&step=sign-in&site=github.com&profile=work-google&fresh=1');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const view = screen.getByTestId('screen');
    expect(view.getAttribute('data-page')).toBe('https://github.com/login');
    expect(view.getAttribute('data-profile')).toBe('work-google');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('on the check step, says "looks signed in" for a session it could not read, and keeps what the person confirms', () => {
    mockProfiles = [
      made({
        accounts: [
          { label: 'Google (me@example.com)', host: 'google.com', source: 'detected' },
          { label: 'GitHub', host: 'github.com', source: 'detected' },
        ],
      }),
    ];
    open(
      'add=profile&step=check&site=google.com&site=github.com&site=x.com&profile=work-google&fresh=1',
    );
    expect(screen.getByText('Signed in as me@example.com')).toBeTruthy();
    expect(screen.getByText(/Looks signed in, I could not read the account/)).toBeTruthy();
    expect(screen.getByText('Not signed in')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'That is me' }));
    expect(mockConfirm.mutate).toHaveBeenCalledWith({
      name: 'work-google',
      host: 'github.com',
      account: '',
    });
    // The person is never blocked from finishing for a site that did not verify.
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});
