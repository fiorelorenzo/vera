import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ConnectorRow } from '../connectors/ConnectorRow';
import { keyStatus } from '../connectors/ops';
import type { CredentialRow } from '../types';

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

const mockMutate = jest.fn();
let mockBusy = false;
jest.mock('../useBrowsers', () => ({
  useTestConnector: () => ({ mutate: mockMutate, isLoading: mockBusy }),
}));
jest.mock('../useTenantSettings', () => ({ problemText: () => '' }));

const server = {
  name: 'linear-seaview',
  transport: { kind: 'streamable-http', url: 'https://mcp.example.com/mcp' },
  auth: {
    kind: 'header',
    header: 'Authorization',
    ref: 'LINEAR_SEAVIEW_API_KEY',
    scheme: 'Bearer',
  },
};
const oauth = { ...server, name: 'slack-seaview', auth: { kind: 'oauth' } };

const row = (over: Partial<CredentialRow> = {}): CredentialRow => ({
  ref: 'LINEAR_SEAVIEW_API_KEY',
  set: true,
  updatedAt: null,
  source: 'file',
  editable: false,
  reason: 'x',
  usedBy: ['server linear-seaview'],
  shared: true,
  ...over,
});

// An account of the installation is checked through the head's own call, which needs the page's query client.
const queryClient = new QueryClient();
const Provider = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const setup = (over: Partial<React.ComponentProps<typeof ConnectorRow>> = {}) =>
  render(
    <ConnectorRow server={server} lang="en" status="set" voices={[]} canTest {...over}>
      {() => null}
    </ConnectorRow>,
    { wrapper: Provider },
  );

/** The row's three-dot menu: opened from the keyboard, then an item is chosen by its name. */
const openMenu = (scope: HTMLElement | Document = document) =>
  fireEvent.keyDown(
    within(scope as HTMLElement).getByRole('button', { name: /More actions for/ }),
    { key: 'Enter' },
  );
const choose = (name: RegExp | string, scope: HTMLElement | Document = document) => {
  openMenu(scope);
  fireEvent.click(screen.getByRole('menuitem', { name }));
};

describe('keyStatus', () => {
  it("reads a key kept in another folder as set, and an OAuth connector as each person's own sign-in", () => {
    expect(keyStatus(server, [row()])).toBe('set');
    expect(keyStatus(server, [row({ set: false })])).toBe('unset');
    expect(keyStatus(oauth, [])).toBe('person');
    expect(keyStatus({ ...oauth, auth: { kind: 'oauth-user' } }, [])).toBe('person');
    expect(keyStatus({ ...server, auth: { kind: 'none' } }, [])).toBe('none');
  });
});

describe('ConnectorRow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBusy = false;
  });

  it("asks for the logo of a connector a person added, by its name, and of the installation's own none", () => {
    mockLogosAsked.length = 0;
    setup();
    expect(mockLogosAsked.map((logo) => JSON.stringify(logo))).toContain(
      JSON.stringify({ kind: 'connector', name: 'linear-seaview' }),
    );
    expect(screen.getByTestId('logo').dataset.letter).toBe('LS');
    mockLogosAsked.length = 0;
    setup({
      server: { name: 'dispatch', transport: { kind: 'stdio', command: 'node', args: [] } },
    });
    expect(mockLogosAsked).toEqual([]);
  });

  it('names a connector without a title by readable words, and says "Each person signs in" for OAuth, never "no key"', () => {
    const { rerender } = setup();
    expect(screen.getByText('Linear Seaview')).toBeTruthy();
    expect(screen.queryByText('linear-seaview')).toBeNull();
    rerender(
      <ConnectorRow server={oauth} lang="en" status="person" voices={[]} canTest>
        {() => null}
      </ConnectorRow>,
    );
    expect(screen.getByText('Each person signs in')).toBeTruthy();
    expect(screen.queryByText('No key needed')).toBeNull();
  });

  it('tests a saved connector by its name, and says how many tools answered', () => {
    setup();
    choose('Test the connection');
    expect(mockMutate).toHaveBeenCalledWith({ server: 'linear-seaview' }, expect.any(Object));
    const { onSuccess } = mockMutate.mock.calls[0][1];
    act(() => onSuccess({ ok: true, status: 200, tools: 7 }));
    expect(screen.getByText('Connected: 7 tools answer')).toBeTruthy();
  });

  it('says what failed, in words, from the code the service names', () => {
    setup();
    choose('Test the connection');
    const { onSuccess } = mockMutate.mock.calls[0][1];
    act(() => onSuccess({ ok: false, code: 'auth', status: 401 }));
    expect(
      screen.getByText(
        'The test did not go through: The address answers, but it asked for a sign-in key',
      ),
    ).toBeTruthy();
    act(() => onSuccess({ ok: false, code: 'no_key' }));
    expect(screen.getByText(/No key is saved for this connector yet/)).toBeTruthy();
  });

  it('offers no test to a reader, none while one runs, and none for a connector each person signs in to', () => {
    const { rerender } = setup({ canTest: false });
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Test the connection' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    mockBusy = true;
    rerender(
      <ConnectorRow server={server} lang="en" status="set" voices={[]} canTest>
        {() => null}
      </ConnectorRow>,
    );
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Testing...' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    rerender(
      <ConnectorRow server={oauth} lang="en" status="person" voices={[]} canTest>
        {() => null}
      </ConnectorRow>,
    );
    expect(screen.queryByRole('button', { name: /More actions for/ })).toBeNull();
  });
});
