import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProfileRow } from '../browsers/ProfileRow';
import { RenameProfileDialog } from '../browsers/RenameProfileDialog';
import { browserName } from '../browsers/browserName';
import type { BrowserProfile } from '../useBrowsers';

const mockRename = { mutate: jest.fn(), isLoading: false, error: null as unknown };
jest.mock('../useBrowsers', () => ({ useRenameBrowser: () => mockRename }));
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
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const profile = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'chat',
  owner: null,
  mine: true,
  state: 'down',
  mounted: true,
  createdHere: false,
  label: null,
  mountLabel: { it: 'Chrome personale', en: 'Personal Chrome' },
  removable: false,
  accounts: [],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

describe('browserName', () => {
  it('prefers the given name, then the connector title in the language, then the id', () => {
    expect(browserName(profile({ label: 'Work' }), 'it')).toBe('Work');
    expect(browserName(profile(), 'it-IT')).toBe('Chrome personale');
    expect(browserName(profile(), 'en')).toBe('Personal Chrome');
    expect(browserName(profile({ mountLabel: { it: null, en: 'Personal Chrome' } }), 'it')).toBe(
      'Personal Chrome',
    );
    expect(browserName(profile({ mountLabel: null }), 'en')).toBe('chat');
  });
});

describe('ProfileRow display name', () => {
  const row = (p: BrowserProfile) =>
    render(
      <ul>
        <ProfileRow profile={p} onSignIn={jest.fn()} panel={null} />
      </ul>,
    );

  it('shows the display name with the id under it', () => {
    row(profile({ label: 'Work' }));
    expect(screen.getByText('Work')).toBeTruthy();
    expect(screen.getByText('id: chat')).toBeTruthy();
  });

  it('shows no id line when the name is the id', () => {
    row(profile({ mountLabel: null }));
    expect(screen.queryByText('id: chat')).toBeNull();
  });
});

describe('RenameProfileDialog', () => {
  beforeEach(() => {
    mockRename.mutate.mockReset();
    mockRename.isLoading = false;
    mockRename.error = null;
  });

  it('starts from the stored name, with the default as the placeholder, and saves the new one by id', () => {
    const onClose = jest.fn();
    mockRename.mutate.mockImplementation((_body: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    render(<RenameProfileDialog profile={profile({ label: 'Work' })} onClose={onClose} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('Work');
    expect(input.placeholder).toBe('Personal Chrome');
    fireEvent.change(input, { target: { value: 'Home' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockRename.mutate).toHaveBeenCalledWith(
      { name: 'chat', label: 'Home' },
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends an empty name to go back to the default', () => {
    render(<RenameProfileDialog profile={profile({ label: 'Work' })} onClose={jest.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockRename.mutate).toHaveBeenCalledWith({ name: 'chat', label: '' }, expect.anything());
  });

  it('holds Save busy while sending and shows a refusal in its words', () => {
    mockRename.isLoading = true;
    mockRename.error = { message: 'the name is a line of text' };
    render(<RenameProfileDialog profile={profile()} onClose={jest.fn()} />);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('the name is a line of text')).toBeTruthy();
  });
});
