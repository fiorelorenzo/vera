import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ProfilePanel } from '../browsers/ProfilePanel';
import type { BrowserProfile } from '../useBrowsers';

const mockUpdate = { mutate: jest.fn(), isLoading: false, isError: false, error: null as unknown };
jest.mock('../useBrowsers', () => ({ useUpdateBrowser: () => mockUpdate }));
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
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));

const profile = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'seaview',
  owner: 'luca@example.com',
  mine: false,
  state: 'down',
  mounted: true,
  voices: ['seaview'],
  createdHere: true,
  label: null,
  mountLabel: null,
  removable: true,
  accounts: [{ label: 'Google (luca@seaview.example)', host: 'google.com', source: 'detected' }],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

const PEOPLE = {
  'luca@example.com': { name: 'Luca', avatar: null },
  'giulia@example.com': { name: 'Giulia', avatar: null },
};
const VOICES = [
  { id: 'vera', label: 'Vera' },
  { id: 'seaview', label: 'Seaview' },
  { id: 'vortex', label: 'Vortex' },
];

const setup = (
  p: BrowserProfile,
  extra: Partial<React.ComponentProps<typeof ProfilePanel>> = {},
) => {
  const handlers = {
    onJob: jest.fn(),
    onImport: jest.fn(),
    onRefresh: jest.fn(),
    onRename: jest.fn(),
    onRemove: jest.fn(),
  };
  render(
    <MemoryRouter>
      <ProfilePanel
        profile={p}
        admin
        canGive
        owners={['giulia@example.com', 'luca@example.com']}
        people={PEOPLE}
        voices={VOICES}
        {...handlers}
        {...extra}
      />
    </MemoryRouter>,
  );
  return handlers;
};

describe('ProfilePanel owner', () => {
  beforeEach(() => {
    mockUpdate.mutate.mockReset();
    mockUpdate.isError = false;
    mockUpdate.error = null;
  });

  it('shows the people it can be given to, with the current owner marked, and gives it only after a choice', () => {
    setup(profile());
    const group = screen.getByRole('group', { name: 'Owner' });
    expect(within(group).getByText('Current')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Give to/ })).toBeNull();
    fireEvent.click(within(group).getByRole('radio', { name: /Giulia/ }));
    expect(screen.getByText(/It goes to Giulia with all its sign-ins/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Give to Giulia' }));
    expect(mockUpdate.mutate).toHaveBeenCalledWith(
      { name: 'seaview', owner: 'giulia@example.com' },
      expect.anything(),
    );
  });

  it('hands a change job to the shell and says it was done', () => {
    const { onJob } = setup(profile());
    mockUpdate.mutate.mockImplementation(
      (_body: unknown, opts: { onSuccess: (r: unknown) => void }) =>
        opts.onSuccess({ profile: profile(), change: { commit: 'abc', job: 'job-1' } }),
    );
    fireEvent.click(screen.getAllByRole('radio', { name: /Giulia/ })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Give to Giulia' }));
    expect(onJob).toHaveBeenCalledWith('job-1');
  });

  it('offers no owner to somebody who is not an administrator', () => {
    setup(profile(), { admin: false, canGive: false });
    expect(screen.queryByRole('group', { name: 'Owner' })).toBeNull();
  });

  it("shows the service's refusal in its words", () => {
    mockUpdate.isError = true;
    mockUpdate.error = { message: 'the owner is a person of this installation' };
    setup(profile());
    expect(screen.getByText('the owner is a person of this installation')).toBeTruthy();
  });
});

describe('ProfilePanel headed', () => {
  beforeEach(() => mockUpdate.mutate.mockReset());

  it('stages the browser as headed from its checkbox, and saves nothing itself', () => {
    const onToggle = jest.fn();
    setup(profile(), { headed: { names: [], onToggle } });
    const box = screen.getByRole('checkbox', {
      name: 'Keep this browser headed',
    }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledWith('seaview', true);
    expect(mockUpdate.mutate).not.toHaveBeenCalled();
  });

  it('shows the browsers the file (or the bar) lists as ticked, and stages taking one out', () => {
    const onToggle = jest.fn();
    setup(profile(), { headed: { names: ['seaview'], onToggle } });
    const box = screen.getByRole('checkbox', { name: 'Keep this browser headed' });
    expect((box as HTMLInputElement).checked).toBe(true);
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledWith('seaview', false);
  });

  it('offers no switch where nothing can be staged (no bar, or no settings.write)', () => {
    setup(profile());
    expect(screen.queryByRole('checkbox', { name: 'Keep this browser headed' })).toBeNull();
  });
});

describe('ProfilePanel voices', () => {
  beforeEach(() => mockUpdate.mutate.mockReset());

  it('ticks the voices that use it and saves the whole list on Save', () => {
    setup(profile({ voices: ['seaview'] }));
    expect((screen.getByRole('checkbox', { name: 'Seaview' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Vera' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate.mutate).toHaveBeenCalledWith(
      { name: 'seaview', voices: ['seaview', 'vera'] },
      expect.anything(),
    );
  });

  it('sends back a voice the person may not use as it was, and never offers it', () => {
    setup(profile({ voices: ['seaview', 'hidden'] }), { admin: false, canGive: false });
    expect(screen.queryByRole('checkbox', { name: 'hidden' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Vortex' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate.mutate).toHaveBeenCalledWith(
      { name: 'seaview', voices: ['seaview', 'vortex', 'hidden'] },
      expect.anything(),
    );
  });
});

describe('ProfilePanel full control', () => {
  it("shows the command that prints the address, never a token, on the owner's own browser", () => {
    const { container } = render(
      <MemoryRouter>
        <ProfilePanel
          profile={profile({ mine: true })}
          admin={false}
          canGive={false}
          owners={[]}
          people={{}}
          voices={VOICES}
          onJob={jest.fn()}
          onImport={jest.fn()}
          onRefresh={jest.fn()}
          onRename={jest.fn()}
          onRemove={jest.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('browser-seaview-command').textContent).toBe(
      'vera browser url seaview',
    );
    expect(container.textContent).toContain('http://127.0.0.1:<port>/<token>');
    expect(screen.getByRole('link', { name: 'Connect one' }).getAttribute('href')).toBe(
      '/settings?area=my-connections&tab=machines',
    );
  });

  it("says only the owner gets it on somebody else's browser", () => {
    setup(profile({ mine: false }));
    expect(screen.queryByTestId('browser-seaview-command')).toBeNull();
    expect(screen.getByText(/Only the owner gets the full-control address/)).toBeTruthy();
  });

  it('copies the command', () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    setup(profile({ mine: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy the command for seaview' }));
    expect(writeText).toHaveBeenCalledWith('vera browser url seaview');
  });
});

describe('ProfilePanel actions', () => {
  it('offers the cookie import, the name and Remove to who may manage it, and Remove stays off while a connector uses it', () => {
    const handlers = setup(profile({ removable: false, createdHere: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(handlers.onImport).toHaveBeenCalledTimes(1);
    expect(handlers.onRename).toHaveBeenCalledTimes(1);
    const remove = screen.getByRole('button', { name: 'Remove' }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(screen.getByText(/A connector uses this browser/)).toBeTruthy();
  });

  it("explains that the operator's own browser is removed in the configuration", () => {
    setup(profile({ createdHere: false, removable: false }));
    expect(screen.getByText(/configuration sets this browser up/)).toBeTruthy();
  });

  it('asks to remove a browser made here that nothing uses', () => {
    const handlers = setup(profile({ removable: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(handlers.onRemove).toHaveBeenCalledTimes(1);
  });

  it('shows no actions to somebody who may not manage it', () => {
    setup(profile({ canManage: false }));
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import cookies' })).toBeNull();
    expect(screen.getByText(/Only its owner or an administrator/)).toBeTruthy();
  });

  it('lists every site with its account, as the row cannot', () => {
    setup(profile());
    expect(screen.getByText('Google (luca@seaview.example)')).toBeTruthy();
  });
});
