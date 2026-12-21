import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ProfileRow } from '../browsers/ProfileRow';
import type { BrowserProfile } from '../useBrowsers';

// Logos have their own tests (`components/Logo`): here none is fetched, so each mark is its letter, and what was asked for is recorded.
const mockLogosAsked: unknown[] = [];
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: (logo: unknown) => {
    if (logo) {
      mockLogosAsked.push(logo);
    }
    return null;
  },
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (
        en[
          typeof values?.count === 'number' ? `${key}_${values.count === 1 ? 'one' : 'other'}` : key
        ] ??
        en[key] ??
        key
      ).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(values?.[name] ?? '')),
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));

const profile = (over: Partial<BrowserProfile> = {}): BrowserProfile => ({
  name: 'personal',
  owner: 'owner@example.com',
  mine: true,
  state: 'down',
  mounted: true,
  voices: ['chat'],
  createdHere: false,
  label: null,
  mountLabel: null,
  removable: false,
  accounts: [
    { label: 'Google (luca@example.com)', host: 'google.com', source: 'detected' },
    { label: 'AWS', host: 'aws.amazon.com' },
    { label: 'Linear', host: null },
  ],
  accountsCheckedAt: null,
  imported: null,
  canManage: true,
  ...over,
});

const setup = (p: BrowserProfile, extra: Partial<React.ComponentProps<typeof ProfileRow>> = {}) =>
  render(
    <ul>
      <ProfileRow
        profile={p}
        voiceNames={['Vera']}
        onSignIn={jest.fn()}
        // eslint-disable-next-line i18next/no-literal-string
        panel={<p>the panel</p>}
        {...extra}
      />
    </ul>,
  );

describe('ProfileRow', () => {
  it('names the sites it is signed in to by their logos, two at most, and counts the rest', () => {
    mockLogosAsked.length = 0;
    setup(profile());
    const list = screen.getByRole('list', { name: 'Signed in to' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Google', 'AWS', 'One more']);
    expect(mockLogosAsked.map((logo) => JSON.stringify(logo))).toEqual(
      expect.arrayContaining([
        JSON.stringify({ kind: 'profile-site', profile: 'personal', host: 'google.com' }),
        JSON.stringify({ kind: 'profile-site', profile: 'personal', host: 'aws.amazon.com' }),
      ]),
    );
    expect(screen.getAllByTestId('logo').map((mark) => mark.dataset.letter)).toEqual(['GO', 'AW']);
  });

  it('shows a state as colour, icon and words, and the voices that use it', () => {
    setup(profile({ state: 'signing-in' }), { voiceNames: ['Vera', 'Seaview'] });
    expect(screen.getByText('Someone is signing in')).toBeTruthy();
    expect(screen.getByText('Vera, Seaview')).toBeTruthy();
  });

  it('says no voice uses it, instead of an empty cell', () => {
    setup(profile(), { voiceNames: [] });
    expect(screen.getByText('No voice')).toBeTruthy();
  });

  it('draws the owner cell only where the list is the administrator\u2019s', () => {
    const { unmount } = setup(profile());
    expect(screen.queryByText('the owner')).toBeNull();
    unmount();
    // eslint-disable-next-line i18next/no-literal-string
    setup(profile(), { owner: <span>the owner</span> });
    expect(screen.getByText('the owner')).toBeTruthy();
  });

  it('opens its panel with Manage and closes it again', () => {
    setup(profile());
    expect(screen.queryByText('the panel')).toBeNull();
    const manage = () => {
      fireEvent.keyDown(screen.getByTestId('browser-menu-personal'), { key: 'Enter' });
      fireEvent.click(screen.getByTestId('browser-menu-personal-manage'));
    };
    manage();
    expect(screen.getByText('the panel')).toBeTruthy();
    manage();
    expect(screen.queryByText('the panel')).toBeNull();
  });

  it('keeps Sign in off, with the reason, for somebody who may not manage the profile, and while somebody is in it', () => {
    const { unmount } = setup(profile({ canManage: false }));
    expect((screen.getByRole('button', { name: /Sign in/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(/Only its owner or an administrator/)).toBeTruthy();
    unmount();
    setup(profile({ state: 'signing-in' }));
    expect(screen.getByRole('button', { name: /Sign in/ })).toHaveAttribute('aria-busy', 'true');
  });

  it('calls Sign in on the row', () => {
    const onSignIn = jest.fn();
    setup(profile(), { onSignIn });
    fireEvent.click(screen.getByRole('button', { name: /Sign in/ }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('shows the purpose line its owner wrote, and no operator notes', () => {
    const { container } = setup({
      ...profile(),
      purpose: 'Calendars of the clinic',
    });
    expect(screen.getByText('Calendars of the clinic')).toBeTruthy();
    expect(container.textContent).not.toContain('agents-mcp');
  });

  it('shows how many bot challenges the profile met in the last 7 days, and that it stays headed', () => {
    const { container } = setup({ ...profile(), challenges7d: 4, headed: true });
    expect(container.textContent).toContain('Bot challenges, last 7 days: 4');
    expect(container.textContent).toContain('Headed');
  });

  it('shows none as 0, and says nothing about headed for a headless profile', () => {
    const { container } = setup(profile());
    expect(container.textContent).toContain('Bot challenges, last 7 days: 0');
    expect(container.textContent).not.toContain('Headed');
  });
});
