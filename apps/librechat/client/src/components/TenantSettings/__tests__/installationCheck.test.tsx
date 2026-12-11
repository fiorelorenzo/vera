import React from 'react';
import { render, screen, within } from '@testing-library/react';
import InstallationCheck from '../areas/InstallationCheck';
import type { HealthAnswer } from '../useHealth';

let mockHealth: { data?: HealthAnswer } = {};
jest.mock('../useHealth', () => ({ useHealth: () => mockHealth }));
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

const working = (name: string) => ({
  name,
  status: 'ok' as const,
  reason: null,
  since: null,
  told: false,
});

describe('the installation check panel of the Features area', () => {
  it('says everything works, with how many parts and when', () => {
    mockHealth = {
      data: {
        enabled: true,
        checkedAt: '2026-11-01T10:00:00.000Z',
        stale: false,
        ok: true,
        checks: [working('assistant-pages'), working('assistant-watch')],
      },
    };
    render(<InstallationCheck lang="en" />);
    const panel = screen.getByTestId('installation-check');
    expect(within(panel).getByText('Everything is working.')).toBeTruthy();
    expect(within(panel).getByText(/2 parts checked\./)).toBeTruthy();
    expect(within(panel).queryByRole('list')).toBeNull();
  });

  it('lists a broken part in the check’s own words with since when, and warns when the check itself has stopped', () => {
    mockHealth = {
      data: {
        enabled: true,
        checkedAt: '2026-11-01T10:00:00.000Z',
        stale: true,
        ok: false,
        checks: [
          {
            name: 'assistant-pages',
            status: 'broken',
            reason: 'container is exited',
            since: '2026-11-01T09:58:00.000Z',
            told: true,
          },
          working('assistant-watch'),
        ],
      },
    };
    render(<InstallationCheck lang="en" />);
    const panel = screen.getByTestId('installation-check');
    expect(within(panel).getByText('Something is not working.')).toBeTruthy();
    const row = within(panel).getByRole('listitem');
    expect(within(row).getByText('assistant-pages')).toBeTruthy();
    expect(within(row).getByText('container is exited')).toBeTruthy();
    expect(within(panel).getByText(/has not run for a few minutes/)).toBeTruthy();
  });

  it('says there is no result yet before the first pass, and draws nothing when the check is off or not answering', () => {
    mockHealth = { data: { enabled: true, checkedAt: null, stale: true, ok: false, checks: [] } };
    const { container, rerender } = render(<InstallationCheck lang="en" />);
    expect(screen.getByText(/No result yet/)).toBeTruthy();
    mockHealth = { data: { enabled: false } };
    rerender(<InstallationCheck lang="en" />);
    expect(container.textContent).toBe('');
    mockHealth = {};
    rerender(<InstallationCheck lang="en" />);
    expect(container.textContent).toBe('');
  });
});
