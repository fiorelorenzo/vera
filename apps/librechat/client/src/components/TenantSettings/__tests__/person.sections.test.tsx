import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SettingsTabValues } from 'librechat-data-provider';
import RegistrySection from '../person/RegistrySection';
import { registry } from '~/components/Nav/Settings/registry';
import { PAGE_SECTION_PARTS, TABS } from '~/components/Nav/Settings/types';
import type { RegistryPart } from '~/components/Nav/Settings/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => strings[key] ?? key,
    useAuthContext: () => ({ token: 'tok' }),
  };
});
let mockAbout = false;
jest.mock('~/components/Nav/Settings/context', () => ({
  useSettingsContext: () => ({ aboutEnabled: mockAbout, langfuseConnectionAccess: false }),
}));
jest.mock('~/components/PageShell/PageTabs', () =>
  jest.requireActual('~/components/PageShell/PageTabs'),
);
// What each part draws is the registry's own business; here only which parts a section takes, and in what shape, is under test.
jest.mock('~/components/Nav/Settings/Content', () => ({
  __esModule: true,
  default: ({ parts }: { parts: RegistryPart[] }) => (
    <ul data-testid="parts">
      {parts.map((part) => (
        <li key={`${part.tab}-${(part.sections ?? ['all']).join()}`}>
          {part.tab}:{(part.sections ?? ['all']).join()}
        </li>
      ))}
    </ul>
  ),
}));

describe('the stock settings become the sections of one page', () => {
  it('leaves no stock entry out and none in two sections', () => {
    const takes = (tab: string, section: string) =>
      Object.entries(PAGE_SECTION_PARTS).filter(([, parts]) =>
        parts.some(
          (part) =>
            part.tab === tab &&
            (part.sections === undefined || part.sections.includes(section as never)),
        ),
      );
    for (const entry of registry) {
      expect({ id: entry.id, sections: takes(entry.tab, entry.section).length }).toEqual({
        id: entry.id,
        sections: 1,
      });
    }
  });

  it('keeps each duplicate in one place: the file page and the machines tab have their own, so the stock rows are gone', () => {
    const ids = registry.map((entry) => entry.id);
    expect(ids).not.toContain('manageFiles');
    expect(ids).not.toContain('codeEnvironments');
  });

  it('ends data and privacy with the revoke, the clear and the account deletion, in that order', () => {
    const data = registry.filter((e) => e.tab === SettingsTabValues.DATA && e.section === 'danger');
    expect(data.map((e) => e.id)).toEqual([
      'revokeKeys',
      'deleteCache',
      'clearChats',
      'deleteAccount',
    ]);
    expect(
      TABS.find((t) => t.id === SettingsTabValues.ACCOUNT)?.sections.map((s) => s.id),
    ).not.toContain('danger');
  });
});

describe('the sections say how they save', () => {
  it('keeps the Langfuse connection, which is saved on the server, out of the browser-only section', () => {
    const takes = (section: keyof typeof PAGE_SECTION_PARTS) =>
      PAGE_SECTION_PARTS[section].some((part) => part.tab === SettingsTabValues.LANGFUSE);
    expect(takes('account')).toBe(true);
    expect(takes('device')).toBe(false);
  });

  it('marks this device\'s preferences "on this device", saved in the browser at once', () => {
    render(<RegistrySection section="device" />);
    expect(screen.getByTestId('device-label').textContent).toBe('on this device');
    expect(screen.getByTestId('person-saves').textContent).toBe(
      'Saved in this browser as soon as you change them.',
    );
  });

  it('offers the device preferences one tab at a time, the About tab only where it is on', () => {
    render(<RegistrySection section="device" />);
    const tabs = () =>
      within(screen.getByRole('tablist'))
        .getAllByRole('tab')
        .map((t) => t.textContent);
    expect(tabs()).toEqual(['General', 'Chat', 'Speech']);
    expect(screen.getByTestId('parts').textContent).toBe(`${SettingsTabValues.GENERAL}:all`);
    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByTestId('parts').textContent).toBe(`${SettingsTabValues.CHAT}:all`);
  });

  it('shows the About tab when the build info is on', () => {
    mockAbout = true;
    render(<RegistrySection section="device" />);
    expect(screen.getByRole('tab', { name: 'About' })).toBeTruthy();
    mockAbout = false;
  });

  it('says the account, memory and data sections save at once and a note confirms it; no device label there', () => {
    for (const [section, words] of [
      [
        'account',
        'Each change is saved to your account as soon as you make it, and a short note confirms it.',
      ],
      [
        'memory',
        'Each change is saved to your account as soon as you make it, and a short note confirms it.',
      ],
      [
        'data',
        'Each setting here is saved as soon as you change it, and a short note confirms it. Anything that deletes asks you to confirm first.',
      ],
    ] as const) {
      const { unmount } = render(<RegistrySection section={section} />);
      expect(screen.getByTestId('person-saves').textContent).toBe(words);
      expect(screen.queryByTestId('device-label')).toBeNull();
      unmount();
    }
  });
});
