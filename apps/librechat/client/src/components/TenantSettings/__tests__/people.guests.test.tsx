import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GuestsPanel } from '../people/GuestsPanel';
import type { AdminGuest, AdminGuestList } from '../people/guests';
import { guestProblemKey } from '../people/guests';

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
jest.mock('~/utils/format', () => ({
  ...jest.requireActual('~/utils/format'),
  formatDay: (value: string) => `on ${value.slice(0, 10)}`,
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const guest = (over: Partial<AdminGuest>): AdminGuest => ({
  id: 'g1',
  email: 'gwen@outside.test',
  inviterEmail: 'hana@example.com',
  scope: ['chats'],
  days: 30,
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
  endedAt: null,
  endedBy: null,
  status: 'active',
  extendableDays: 60,
  ...over,
});
const list = (guests: AdminGuest[]): AdminGuestList => ({
  guests,
  limits: { days: 30, maxDays: 90, perPerson: 10 },
});

const mount = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <GuestsPanel language="en-US" />
    </QueryClientProvider>,
  );

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockDelete.mockReset();
});

describe('the guests an administrator sees', () => {
  it('lists each with who invited it, what it was shared and how it stands, and offers actions on the active ones only', async () => {
    mockGet.mockResolvedValue(
      list([
        guest({}),
        guest({
          id: 'g2',
          email: 'gus@outside.test',
          scope: ['chats', 'artifacts'],
          status: 'expired',
          expiresAt: '2026-12-10T00:00:00.000Z',
          extendableDays: 0,
        }),
        guest({
          id: 'g3',
          email: 'gil@outside.test',
          inviterEmail: null,
          status: 'ended',
          endedAt: '2026-12-12T00:00:00.000Z',
          endedBy: 'person',
          extendableDays: 0,
        }),
      ]),
    );
    mount();
    const one = await screen.findByTestId('guest-row-g1');
    expect(mockGet).toHaveBeenCalledWith('/api/tenant/guests/all');
    expect(one.textContent).toContain('gwen@outside.test');
    expect(one.textContent).toContain('Invited by hana@example.com');
    expect(one.textContent).toContain('Chats');
    expect(one.textContent).toContain('Until on 2026-12-31');
    expect(screen.getByTestId('guest-status-g1').textContent).toBe('Active');
    expect(screen.getByTestId('guest-row-g2').textContent).toContain('Chats, Artifacts');
    expect(screen.getByTestId('guest-status-g2').textContent).toBe('Ran out');
    expect(screen.getByTestId('guest-row-g3').textContent).toContain('Ended on on 2026-12-12');
    expect(screen.getByTestId('guest-row-g3').textContent).toContain(
      'Invited by someone no longer listed',
    );
    expect(screen.getByTestId('guest-extend-g1')).toBeTruthy();
    expect(screen.getByTestId('guest-end-g1')).toBeTruthy();
    for (const id of ['g2', 'g3']) {
      expect(screen.queryByTestId(`guest-extend-${id}`)).toBeNull();
      expect(screen.queryByTestId(`guest-end-${id}`)).toBeNull();
    }
  });

  it('says so when there is none, and when the list could not be read', async () => {
    mockGet.mockResolvedValueOnce(list([]));
    const { unmount } = mount();
    expect((await screen.findByTestId('guests-empty')).textContent).toContain('No guest');
    unmount();
    mockGet.mockRejectedValueOnce(new Error('down'));
    mount();
    expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
  });
});

describe('extending a guest', () => {
  it('asks for whole days up to what is left, says the most it may be given, and does it at once', async () => {
    mockGet.mockResolvedValue(list([guest({ extendableDays: 12 })]));
    mockPost.mockResolvedValue({ guest: guest({ expiresAt: '2027-01-10T00:00:00.000Z' }) });
    mount();
    fireEvent.click(await screen.findByTestId('guest-extend-g1'));
    expect(screen.getByRole('dialog').textContent).toContain('Up to 12 more days');
    expect(screen.getByRole('dialog').textContent).toContain('does not wait for Save');
    const field = screen.getByLabelText('Days to add') as HTMLInputElement;
    expect(field.value).toBe('7');
    const confirm = screen.getByRole('button', { name: 'Extend' });
    fireEvent.change(field, { target: { value: '13' } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: '0' } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: '12' } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/tenant/guests/g1/extend', { days: 12 }),
    );
    expect((await screen.findByRole('status')).textContent).toContain(
      'now lasts until on 2027-01-10',
    );
  });

  it('says a guest that already lasts as long as a guest may is not extended, and offers no field', async () => {
    mockGet.mockResolvedValue(list([guest({ extendableDays: 0 })]));
    mount();
    fireEvent.click(await screen.findByTestId('guest-extend-g1'));
    expect(screen.getByRole('dialog').textContent).toContain(
      'already lasts as long as a guest may',
    );
    expect(screen.queryByLabelText('Days to add')).toBeNull();
  });

  it('says in a sentence what the head refused with', async () => {
    mockGet.mockResolvedValue(list([guest({ extendableDays: 12 })]));
    mockPost.mockRejectedValue({
      response: { data: { code: 'beyond_cap', maxDays: 90, remaining: 3 } },
    });
    mount();
    fireEvent.click(await screen.findByTestId('guest-extend-g1'));
    fireEvent.click(screen.getByRole('button', { name: 'Extend' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'A guest lasts at most 90 days from its invitation: 3 more can be given.',
    );
    expect(guestProblemKey('nonsense')).toBe('com_tenant_settings_guests_error_failed');
  });
});

describe('ending a guest', () => {
  it('says what happens, does it only when asked, and says it is done', async () => {
    mockGet.mockResolvedValue(list([guest({})]));
    mockDelete.mockResolvedValue({ ok: true, failures: [] });
    mount();
    fireEvent.click(await screen.findByTestId('guest-end-g1'));
    expect(screen.getByRole('dialog').textContent).toContain('is refused at its next request');
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'End now' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/tenant/guests/g1'));
    expect((await screen.findByRole('status')).textContent).toContain(
      'gwen@outside.test has been ended',
    );
  });
});
