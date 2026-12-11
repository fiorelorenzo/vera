import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LinkedAccountsBlock } from '../linked/LinkedAccounts';
import type { Account, LinkedAnswer } from '../linked/ops';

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

const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { put: (...args: unknown[]) => mockPut(...args) },
}));

const account = (over: Partial<Account> = {}): Account => ({
  kind: 'whatsapp',
  server: 'whatsapp-ann',
  owner: 'ann@example.com',
  mine: false,
  state: 'not-linked',
  as: null,
  blocked: null,
  canLink: false,
  canRemove: false,
  tools: [],
  flow: null,
  ...over,
});
const answer = (
  accounts: Account[],
  telegram: Partial<LinkedAnswer['telegram']> = {},
): LinkedAnswer => ({
  accounts,
  may: { add: { whatsapp: true, telegram: true } },
  telegram: { needsKey: false, keyPending: false, canSaveKey: true, ...telegram },
});

describe('the linked accounts overview of the Connectors area', () => {
  beforeEach(() => mockPut.mockReset());

  it("asks for each row's logo by the catalog entry of its kind", () => {
    mockLogosAsked.length = 0;
    render(
      <LinkedAccountsBlock
        answer={answer([
          account(),
          account({ kind: 'telegram', server: 'telegram-bob', owner: 'bob@example.com' }),
        ])}
        failed={false}
        onJob={jest.fn()}
      />,
    );
    expect(mockLogosAsked.map((logo) => JSON.stringify(logo))).toEqual([
      JSON.stringify({ kind: 'catalog', id: 'whatsapp' }),
      JSON.stringify({ kind: 'catalog', id: 'telegram' }),
    ]);
  });

  it('draws nothing when there is no account and no application to save', () => {
    const { container } = render(
      <LinkedAccountsBlock answer={answer([])} failed={false} onJob={jest.fn()} />,
    );
    expect(container.innerHTML).toBe('');
    const unread = render(
      <LinkedAccountsBlock answer={undefined} failed={false} onJob={jest.fn()} />,
    );
    expect(unread.container.innerHTML).toBe('');
  });

  it('lists everyone with an Owner column and the state in words, and never says who the account is', () => {
    render(
      <LinkedAccountsBlock
        answer={answer([
          account({ state: 'linked' }),
          account({
            kind: 'telegram',
            server: 'telegram-bob',
            owner: 'bob@example.com',
            state: 'expired',
          }),
        ])}
        failed={false}
        onJob={jest.fn()}
      />,
    );
    expect(screen.getByRole('columnheader', { name: 'Owner' })).toBeTruthy();
    expect(screen.getByTestId('linked-whatsapp-ann-owner').textContent).toBe('ann@example.com');
    expect(screen.getByTestId('linked-telegram-bob-owner').textContent).toBe('bob@example.com');
    expect(screen.getByTestId('linked-whatsapp-ann-state').textContent).toBe('Linked');
    expect(screen.getByTestId('linked-telegram-bob-state').textContent).toBe('Link expired');
  });

  it('is read only: no Link, Link again or Remove button', () => {
    render(
      <LinkedAccountsBlock
        answer={answer([
          account({ state: 'linked' }),
          account({ server: 'whatsapp-bob', state: 'expired' }),
        ])}
        failed={false}
        onJob={jest.fn()}
      />,
    );
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('says a WhatsApp the installation gave no admin key is blocked, and a service that is not running', () => {
    render(
      <LinkedAccountsBlock
        answer={answer([
          account({ blocked: 'no-admin-key' }),
          account({ kind: 'telegram', server: 'telegram-bob', state: 'not-running' }),
        ])}
        failed={false}
        onJob={jest.fn()}
      />,
    );
    expect(screen.getByText(/no admin key/)).toBeTruthy();
    expect(screen.getByTestId('linked-telegram-bob-state').textContent).toBe('Service not running');
  });

  it("offers the installation's Telegram application to an administrator who may save it, and saves it once", async () => {
    mockPut.mockResolvedValue({ job: { id: 'job-key' } });
    const onJob = jest.fn();
    render(
      <LinkedAccountsBlock
        answer={answer([], { needsKey: true, canSaveKey: true })}
        failed={false}
        onJob={onJob}
      />,
    );
    fireEvent.change(screen.getByLabelText('API id'), { target: { value: '12345' } });
    fireEvent.change(screen.getByLabelText('API hash'), { target: { value: 'a'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-key'));
    expect(mockPut).toHaveBeenCalledWith('/api/tenant/settings/linked-accounts/telegram/key', {
      apiId: '12345',
      apiHash: 'a'.repeat(32),
    });
  });

  it('offers no form to someone who may not save the application', () => {
    const { container } = render(
      <LinkedAccountsBlock
        answer={answer([], { needsKey: true, canSaveKey: false })}
        failed={false}
        onJob={jest.fn()}
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('says the list could not be read', () => {
    render(<LinkedAccountsBlock answer={undefined} failed onJob={jest.fn()} />);
    expect(screen.getByText(/could not be read/)).toBeTruthy();
  });
});
