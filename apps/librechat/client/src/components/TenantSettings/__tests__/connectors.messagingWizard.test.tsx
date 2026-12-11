import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConnectWizard } from '../connectors/ConnectWizard';
import type { SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
// The dialog has its own tests; here only which account it is opened for, and that closing it leaves the wizard, are under test.
jest.mock('../linked/LinkAccountDialog', () => ({
  LinkAccountDialog: ({
    account,
    onClose,
  }: {
    account: { server: string; kind: string };
    onClose: () => void;
  }) => (
    <div data-testid="link-dialog" data-server={account.server} data-kind={account.kind}>
      <button type="button" aria-label="close-dialog" onClick={onClose} />
    </div>
  ),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
  },
}));

const WHATSAPP = {
  id: 'whatsapp',
  name: 'WhatsApp',
  summary: { en: 'Read and send your WhatsApp messages' },
  access: { en: 'it can read and send messages as your number' },
  url: null,
  host: null,
  auth: {
    kind: 'messaging',
    hosted: 'openwa',
    help: { en: ['Keep the phone with that number at hand.'] },
  },
  readTools: ['list_chats'],
  voices: 'chat',
  check: { tool: 'list_chats', arguments: {}, noun: { en: 'chats' } },
  added: [] as string[],
};
const TELEGRAM = {
  ...WHATSAPP,
  id: 'telegram',
  name: 'Telegram',
  summary: { en: 'Read and send your Telegram messages' },
  auth: { kind: 'messaging', hosted: 'telegram', help: { en: ['You sign in with a code.'] } },
};
const LINEAR = {
  id: 'linear',
  name: 'Linear',
  summary: { en: 'Read and update your issues' },
  access: { en: 'it can read your issues' },
  url: 'https://mcp.linear.example/mcp',
  host: 'mcp.linear.example',
  auth: { kind: 'oauth' },
  readTools: ['get_*'],
  voices: 'chat',
  check: { tool: 'list_projects', arguments: {}, noun: { en: 'projects' } },
  added: [] as string[],
};

const state = (capabilities: string[] = ['connectors.add_supported']): SettingsState => ({
  revision: 'rev-4',
  config: { voices: [], servers: [], roles: [], credentials: {} },
  credentials: [],
  jobs: [],
  capabilities,
});

const account = (kind: 'whatsapp' | 'telegram', over: Record<string, unknown> = {}) => ({
  kind,
  server: `${kind}-ann`,
  owner: 'ann@example.com',
  mine: true,
  state: 'not-linked',
  as: null,
  blocked: null,
  canLink: true,
  canRemove: true,
  tools: [],
  flow: null,
  ...over,
});
const linked = (
  over: {
    accounts?: unknown[];
    telegram?: Record<string, boolean>;
    add?: Record<string, boolean>;
  } = {},
) => ({
  accounts: over.accounts ?? [],
  may: { add: { whatsapp: true, telegram: true, ...over.add } },
  telegram: { needsKey: false, keyPending: false, canSaveKey: false, ...over.telegram },
});

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

let mockLinked: unknown;
const setup = (
  search: string,
  entries: unknown[] = [WHATSAPP, TELEGRAM, LINEAR],
  current = state(),
) => {
  mockGet.mockImplementation((url: string) => {
    if (url.endsWith('/connectors/catalog')) return Promise.resolve({ entries });
    if (url.endsWith('/linked-accounts')) return Promise.resolve(mockLinked);
    if (url.includes('/jobs/'))
      return Promise.resolve({ id: 'job-1', status: 'done', message: '' });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?area=connectors&add=supported&${search}`]}>
        <Where />
        <ConnectWizard state={current} lang="en" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

/** The Add button as it is now: the wizard draws it anew when the catalog answers. */
const addButton = () => screen.getByRole('button', { name: 'Add it' }) as HTMLButtonElement;
const card = (id: string) => screen.findByTestId(`catalog-${id}`) as Promise<HTMLButtonElement>;

beforeEach(() => {
  jest.resetAllMocks();
  location = '';
  mockLinked = linked();
  window.sessionStorage.clear();
});

describe('the Add list of the connectors page', () => {
  it('offers WhatsApp and Telegram as cards, to a person who holds no right to save keys', async () => {
    setup('step=choose');
    const whatsapp = await card('whatsapp');
    const telegram = await card('telegram');
    expect(whatsapp.disabled).toBe(false);
    expect(telegram.disabled).toBe(false);
    expect(whatsapp.textContent).toContain('You link your own account');
    expect(whatsapp.textContent).not.toContain('Added');
  });

  it('reads Added on the kind the person already has, and does not let it be picked again', async () => {
    setup('step=choose', [{ ...WHATSAPP, added: ['whatsapp-ann'] }, TELEGRAM, LINEAR]);
    const whatsapp = await card('whatsapp');
    expect(whatsapp.textContent).toContain('Added');
    expect(whatsapp.disabled).toBe(true);
    expect((await card('telegram')).disabled).toBe(false);
  });

  it('picks a card, keeps the choice in the address and goes to the Add step with Next', async () => {
    setup('step=choose');
    fireEvent.click(await card('telegram'));
    await waitFor(() => expect(location).toContain('catalog=telegram'));
    expect(location).not.toContain('server=');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Telegram is added for you, as your own account.')).toBeTruthy();
    expect(location).toContain('step=add');
  });
});

describe('the Add step', () => {
  it('says what it allows and the advice of the entry, then adds the account, follows the job and opens the link dialog', async () => {
    mockPost.mockResolvedValue({
      account: {
        kind: 'whatsapp',
        server: 'whatsapp-ann',
        owner: 'ann@example.com',
        mine: true,
        state: 'not-linked',
        as: null,
      },
      job: { id: 'job-1' },
    });
    setup('step=add&catalog=whatsapp');
    expect(await screen.findByText('WhatsApp is added for you, as your own account.')).toBeTruthy();
    expect(
      screen.getByText('What it allows. it can read and send messages as your number'),
    ).toBeTruthy();
    expect(screen.getByText('Keep the phone with that number at hand.')).toBeTruthy();
    await screen.findByRole('button', { name: 'Add it' });
    await waitFor(() => expect(addButton().disabled).toBe(false));
    mockLinked = linked({ accounts: [account('whatsapp')] });
    fireEvent.click(addButton());
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/linked-accounts/accounts', {
        kind: 'whatsapp',
      }),
    );
    await waitFor(() => expect(location).toContain('server=whatsapp-ann'));
    expect(location).toContain('job=job-1');
    // The job is followed; once it is done Next opens the Link step with the dialog for the new account.
    await waitFor(() =>
      expect(mockGet.mock.calls.some(([url]) => String(url).includes('/jobs/job-1'))).toBe(true),
    );
    const next = await screen.findByRole('button', { name: 'Next' });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(next);
    const dialog = await screen.findByTestId('link-dialog');
    expect(dialog.getAttribute('data-server')).toBe('whatsapp-ann');
    expect(dialog.getAttribute('data-kind')).toBe('whatsapp');
    // Closing the dialog leaves the wizard.
    fireEvent.click(screen.getByRole('button', { name: 'close-dialog' }));
    await waitFor(() => expect(location).not.toContain('add='));
  });

  it('shows the refusal in the service words when the account cannot be added', async () => {
    mockPost.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        response: {
          status: 409,
          data: {
            ok: false,
            code: 'already_added',
            message: 'You already have a WhatsApp account.',
          },
        },
      }),
    );
    setup('step=add&catalog=whatsapp');
    await screen.findByRole('button', { name: 'Add it' });
    await waitFor(() => expect(addButton().disabled).toBe(false));
    fireEvent.click(addButton());
    expect(await screen.findByText('You already have a WhatsApp account.')).toBeTruthy();
  });

  it('blocks Add for a person who may not add the kind', async () => {
    mockLinked = linked({ add: { whatsapp: false } });
    setup('step=add&catalog=whatsapp');
    await screen.findByText('WhatsApp is added for you, as your own account.');
    expect((screen.getByRole('button', { name: 'Add it' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('blocks Telegram until the application is saved, and an administrator saves it in the step', async () => {
    mockLinked = linked({ telegram: { needsKey: true, canSaveKey: true } });
    mockPut.mockResolvedValue({ saved: true, job: { id: 'job-key' } });
    setup('step=add&catalog=telegram');
    const idField = await screen.findByLabelText('API id');
    expect((screen.getByRole('button', { name: 'Add it' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(idField, { target: { value: '123456' } });
    fireEvent.change(screen.getByLabelText('API hash'), { target: { value: 'a'.repeat(32) } });
    mockLinked = linked({ telegram: { needsKey: false, keyPending: true, canSaveKey: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/settings/linked-accounts/telegram/key', {
        apiId: '123456',
        apiHash: 'a'.repeat(32),
      }),
    );
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Add it' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.queryByLabelText('API hash')).toBeNull();
  });

  it('asks a person who cannot save the application to ask an administrator, with no form and Add off', async () => {
    mockLinked = linked({ telegram: { needsKey: true, canSaveKey: false } });
    setup('step=add&catalog=telegram');
    expect(await screen.findByText(/Ask an administrator to save it/)).toBeTruthy();
    expect(screen.queryByLabelText('API id')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add it' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
