import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import GuestInvite from '../GuestInvite';

let mockStartup: Record<string, unknown>;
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
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: mockStartup }) }));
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

const LIMITS = { days: 30, maxDays: 90, perPerson: 10 };
const GUEST = {
  id: 'guest-1',
  email: 'gwen@outside.test',
  name: 'gwen',
  scope: ['chats'],
  expiresAt: '2026-12-31T00:00:00.000Z',
};
const onPick = jest.fn();

const mount = (props: Partial<React.ComponentProps<typeof GuestInvite>> = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <GuestInvite kind="chats" chosenIds={[]} disabled={false} onPick={onPick} {...props} />
    </QueryClientProvider>,
  );
};

const typeEmail = (value: string) =>
  fireEvent.change(screen.getByTestId('guest-invite-email'), { target: { value } });

beforeEach(() => {
  jest.clearAllMocks();
  mockStartup = { guestInvites: LIMITS };
  mockGet.mockResolvedValue({ guests: [], limits: LIMITS });
  Object.assign(navigator, { clipboard: { writeText: jest.fn().mockResolvedValue(undefined) } });
});

describe('guests from outside, in a share dialog', () => {
  it('is not offered to a person the head did not say may invite one', () => {
    mockStartup = {};
    mount();
    expect(screen.queryByTestId('guest-invite')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('invites an address for the default days, says what was shared, names the guest and shows the single-use link once', async () => {
    mockPost.mockResolvedValue({
      guest: GUEST,
      link: 'https://vera.example.test/invite#abc',
      existing: false,
    });
    mount();
    expect(screen.getByTestId('guest-invite-days')).toHaveValue(30);
    expect(screen.getByTestId('guest-invite-submit')).toBeDisabled();

    typeEmail('Gwen@Outside.test');
    fireEvent.change(screen.getByTestId('guest-invite-days'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('guest-invite-submit'));

    await waitFor(() => expect(onPick).toHaveBeenCalledWith(GUEST));
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/guests', {
      email: 'Gwen@Outside.test',
      days: 1,
      scope: ['chats'],
    });
    expect(screen.getByTestId('guest-invite-link')).toHaveTextContent(
      'https://vera.example.test/invite#abc',
    );
    fireEvent.click(screen.getByTestId('guest-invite-copy'));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'https://vera.example.test/invite#abc',
      ),
    );
  });

  it('says what an artifact is shared as, and adds a guest the person already had with no second link', async () => {
    mockGet.mockResolvedValue({ guests: [GUEST], limits: LIMITS });
    mockPost.mockResolvedValue({ guest: GUEST, link: null, existing: true });
    mount({ kind: 'artifacts' });
    expect(screen.getByText(/read this artifact/)).toBeInTheDocument();

    typeEmail('gwen@outside.test');
    fireEvent.click(screen.getByTestId('guest-invite-submit'));
    await waitFor(() => expect(screen.getByTestId('guest-invite-done')).toBeInTheDocument());
    expect(screen.queryByTestId('guest-invite-link')).toBeNull();
    expect(mockPost.mock.calls[0][1].scope).toEqual(['artifacts']);
  });

  it("lists the person's own guests with their day, adds one with a press, and no longer offers one already named", async () => {
    mockGet.mockResolvedValue({ guests: [GUEST], limits: LIMITS });
    const { rerender } = mount();
    const list = await screen.findByTestId('guest-invite-own');
    expect(within(list).getByText('gwen@outside.test')).toBeInTheDocument();
    expect(within(list).getByText(/Until/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('guest-invite-add-guest-1'));
    expect(onPick).toHaveBeenCalledWith(GUEST);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <GuestInvite kind="chats" chosenIds={['guest-1']} disabled={false} onPick={onPick} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByTestId('guest-invite-own')).toBeNull());
  });

  it('ends a guest only on the second press, and refreshes the list', async () => {
    mockGet.mockResolvedValue({ guests: [GUEST], limits: LIMITS });
    mockDelete.mockResolvedValue({ ok: true });
    mount();
    const end = await screen.findByTestId('guest-invite-end-guest-1');
    fireEvent.click(end);
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('guest-invite-end-guest-1'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/tenant/guests/guest-1'));
  });

  it.each([
    ['has_account', /cannot be invited as a guest/],
    ['company_address', /belongs to your company/],
    ['ending', /still being closed/],
    ['limit', /You already have 10 guests/],
    ['bad_days', /1 to 90 days/],
    ['forbidden', /does not let you invite/],
    ['failed', /could not be invited/],
  ])('says in words what the head refused with %s, and names nobody', async (code, words) => {
    mockPost.mockRejectedValue({ response: { data: { code } } });
    mount();
    typeEmail('gwen@outside.test');
    fireEvent.click(screen.getByTestId('guest-invite-submit'));
    expect(await screen.findByTestId('guest-invite-error')).toHaveTextContent(words);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('does not send an address that is not one, or days outside the limits', () => {
    mount();
    typeEmail('not an address');
    expect(screen.getByTestId('guest-invite-submit')).toBeDisabled();
    typeEmail('gwen@outside.test');
    expect(screen.getByTestId('guest-invite-submit')).toBeEnabled();
    for (const days of ['0', '91', '', '2.5']) {
      fireEvent.change(screen.getByTestId('guest-invite-days'), { target: { value: days } });
      expect(screen.getByTestId('guest-invite-submit')).toBeDisabled();
    }
  });
});
