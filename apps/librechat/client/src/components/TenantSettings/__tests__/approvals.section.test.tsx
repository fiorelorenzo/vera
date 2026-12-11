import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ApprovalSection from '../person/ApprovalSection';
import { PERSON_AREAS } from '../person/areas';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const table = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/components/Connections', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/MemoryBrowser/CleanupPanel', () => ({ CleanupPanel: () => null }));
jest.mock('../person/RegistrySection', () => ({ __esModule: true, default: () => null }));

const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: (...a: unknown[]) => mockGet(...a), put: (...a: unknown[]) => mockPut(...a) },
}));

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const MODES = ['always-ask-cached', 'always-ask', 'write', 'yolo'];
const DEFAULTS = { mode: 'yolo', ask: ['gh pr merge*'], allow: [], restrictedFolders: [] };

/** The service's answer for a person: what they chose, the cap their role holds, and what an assignment is started with. */
const answer = (over: Record<string, unknown> = {}) => {
  const settings = { ...DEFAULTS, ...((over.settings as object) ?? {}) };
  return {
    defaults: DEFAULTS,
    cap: { maxMode: null, allowPatterns: true },
    limited: { mode: false, allow: false },
    effective: settings,
    modes: MODES,
    ...over,
    settings,
    set: {
      mode: false,
      ask: false,
      allow: false,
      restrictedFolders: false,
      ...((over.set as object) ?? {}),
    },
  };
};

const wrap = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      <ApprovalSection />
    </QueryClientProvider>,
  );

beforeEach(() => {
  mockGet.mockReset();
  mockPut.mockReset();
});

describe("the approval of a person's own assignments", () => {
  it('shows the four modes in omp’s order, the one chosen and what it means, and the lists', async () => {
    mockGet.mockResolvedValue(
      answer({
        settings: {
          mode: 'always-ask',
          ask: ['git push*'],
          allow: ['pnpm test*'],
          restrictedFolders: ['~/secrets'],
        },
      }),
    );
    wrap();
    const group = await screen.findByRole('radiogroup', { name: 'When to ask' });
    expect(
      within(group)
        .getAllByRole('radio')
        .map((r) => (r as HTMLInputElement).value),
    ).toEqual(MODES);
    expect(within(group).getByRole('radio', { name: 'Always ask' })).toBeChecked();
    expect(screen.getByTestId('mode-help')).toHaveTextContent(
      'Reads go through. Every write and every command asks.',
    );
    for (const entry of ['git push*', 'pnpm test*', '~/secrets'])
      expect(screen.getByText(entry)).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/tenant/approvals');
  });

  it('saves a choice of mode at once, as the service reads it, and shows the answer', async () => {
    mockGet.mockResolvedValue(answer());
    mockPut.mockResolvedValue(answer({ settings: { mode: 'write' }, set: { mode: true } }));
    wrap();
    fireEvent.click(await screen.findByRole('radio', { name: 'Ask for commands' }));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/approvals', { mode: 'write' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Ask for commands' })).toBeChecked(),
    );
    expect(screen.getByTestId('mode-help')).toHaveTextContent(
      'Reads and writes go through. Every command asks.',
    );
  });

  it('adds a command, tidied, once, and removes one, each saved at once as the whole list', async () => {
    mockGet.mockResolvedValue(answer({ settings: { ask: ['git push*'] } }));
    mockPut.mockImplementation(async (_url: string, body: { ask: string[] }) =>
      answer({ settings: { ask: body.ask }, set: { ask: true } }),
    );
    wrap();
    const field = await screen.findByLabelText('Add a command that always asks');
    fireEvent.change(field, { target: { value: '  rm   -rf *  ' } });
    fireEvent.submit(field.closest('form') as HTMLFormElement);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/approvals', {
        ask: ['git push*', 'rm -rf *'],
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Remove git push*' }));
    await waitFor(() =>
      expect(mockPut).toHaveBeenLastCalledWith('/api/tenant/approvals', { ask: ['rm -rf *'] }),
    );
    // The same command twice is not an entry twice: Add stays off.
    fireEvent.change(await screen.findByLabelText('Add a command that always asks'), {
      target: { value: 'rm -rf *' },
    });
    expect(screen.getAllByRole('button', { name: 'Add' })[0]).toBeDisabled();
  });

  it('keeps the folders that always ask in their own list', async () => {
    mockGet.mockResolvedValue(answer());
    mockPut.mockResolvedValue(
      answer({ settings: { restrictedFolders: ['~/secrets'] }, set: { restrictedFolders: true } }),
    );
    wrap();
    const field = await screen.findByLabelText('Add a folder that always asks');
    fireEvent.change(field, { target: { value: '~/secrets' } });
    fireEvent.submit(field.closest('form') as HTMLFormElement);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/approvals', {
        restrictedFolders: ['~/secrets'],
      }),
    );
  });

  it('says what the role allows: a mode above it is off, the commands that never ask are off, and each is said in words', async () => {
    mockGet.mockResolvedValue(answer({ cap: { maxMode: 'write', allowPatterns: false } }));
    wrap();
    const group = await screen.findByRole('radiogroup', { name: 'When to ask' });
    expect(within(group).getByRole('radio', { name: 'Never ask' })).toBeDisabled();
    expect(within(group).getByRole('radio', { name: 'Ask for commands' })).not.toBeDisabled();
    expect(screen.getByTestId('mode-cap')).toHaveTextContent(
      'Your role allows "Ask for commands" at most.',
    );
    expect(screen.getByLabelText('Add a command that never asks')).toBeDisabled();
    expect(
      screen.getByText('Your role does not let you name commands that never ask.'),
    ).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('radio', { name: 'Never ask' }));
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('says what an assignment starts with when the role cuts a choice made before the cap was lowered', async () => {
    mockGet.mockResolvedValue(
      answer({
        settings: { mode: 'yolo', allow: ['pnpm test*'] },
        cap: { maxMode: 'always-ask', allowPatterns: false },
        limited: { mode: true, allow: true },
        effective: { ...DEFAULTS, mode: 'always-ask', allow: [] },
      }),
    );
    wrap();
    expect(await screen.findByTestId('mode-limited')).toHaveTextContent(
      'You chose "Never ask", but your role allows "Always ask" at most, so your assignments start with "Always ask".',
    );
    expect(
      screen.getByText(/Your role does not apply the commands you listed here/),
    ).toBeInTheDocument();
  });

  it('offers the way back only when something was set, and sends null for every field', async () => {
    mockGet.mockResolvedValue(answer());
    wrap();
    expect(await screen.findByTestId('approval-default')).toHaveTextContent(
      "These are the installation's defaults.",
    );
    expect(
      screen.queryByRole('button', { name: "Back to the installation's defaults" }),
    ).toBeNull();
  });

  it('resets to the installation’s defaults with one null per field', async () => {
    mockGet.mockResolvedValue(answer({ settings: { mode: 'write' }, set: { mode: true } }));
    mockPut.mockResolvedValue(answer());
    wrap();
    fireEvent.click(
      await screen.findByRole('button', { name: "Back to the installation's defaults" }),
    );
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/approvals', {
        mode: null,
        ask: null,
        allow: null,
        restrictedFolders: null,
      }),
    );
    expect(await screen.findByTestId('approval-default')).toBeInTheDocument();
  });

  it('says what no choice changes, and shows a refusal of the service in its words', async () => {
    mockGet.mockResolvedValue(answer());
    mockPut.mockRejectedValue({
      response: {
        status: 422,
        data: { ok: false, code: 'capped', message: 'your role allows write at most' },
      },
    });
    wrap();
    expect(await screen.findByTestId('approval-guards')).toHaveTextContent(
      /never publishes anything but its own branch/,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Always ask' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('your role allows write at most');
  });

  it('says so when the settings cannot be read', async () => {
    mockGet.mockRejectedValue({
      response: { status: 502, data: { message: 'the Settings service is not answering' } },
    });
    wrap();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'the Settings service is not answering',
    );
  });
});

describe('the section in the person’s own settings', () => {
  const offered = (access: Partial<Parameters<(typeof PERSON_AREAS)[0]['offered']>[0]>) =>
    PERSON_AREAS.find((area) => area.id === 'agent-approvals')?.offered({
      settingsEnabled: true,
      memoryBrowserEnabled: false,
      dispatchEnabled: true,
      sees: () => true,
      ...access,
    });

  it('is offered to a person who may give assignments, on an installation with the Settings service, and to nobody else', () => {
    expect(offered({})).toBe(true);
    expect(offered({ dispatchEnabled: false })).toBe(false);
    expect(offered({ settingsEnabled: false })).toBe(false);
  });
});
