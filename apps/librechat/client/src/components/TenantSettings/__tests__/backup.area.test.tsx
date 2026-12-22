import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Backup from '../areas/Backup';
import type { AreaProps } from '../areas/types';
import { EMPTY_STAGED } from '../ops';
import type { Staged } from '../ops';
import type { BackupsAnswer } from '../useBackups';

const mockRequest = { get: jest.fn(), put: jest.fn(), post: jest.fn() };
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequest.get(...args),
    put: (...args: unknown[]) => mockRequest.put(...args),
    post: (...args: unknown[]) => mockRequest.post(...args),
  },
}));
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

const NEW_KEY = 'ab'.repeat(32);

const answer = (over: Partial<BackupsAnswer> = {}): BackupsAnswer => ({
  ok: true,
  supported: true,
  reason: null,
  dir: '/srv/backups',
  defaultDir: '/srv/backups',
  key: { present: true, fingerprint: 'abababab' },
  schedule: { every: 'off', at: '03:00', weekday: 0, keep: 7 },
  running: null,
  last: null,
  copies: [],
  ...over,
});

/** The shell's part: what the bar holds is its state, handed to the area, which stages into it. */
function Shell({ config }: { config?: Record<string, unknown> }) {
  const [staged, setStaged] = React.useState<Staged>(EMPTY_STAGED);
  return (
    <>
      <Backup
        {...({
          lang: 'en',
          staged,
          onFile: setStaged,
          state: { config: config ?? {} },
        } as unknown as AreaProps)}
      />
      <output data-testid="held">{JSON.stringify(staged.backup ?? null)}</output>
    </>
  );
}

/** A page open on the Backup area: a fresh cache each time, as after a reload. */
const open = (config?: Record<string, unknown>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Shell config={config} />
    </QueryClientProvider>,
  );

const held = () => JSON.parse(screen.getByTestId('held').textContent ?? 'null');

beforeEach(() => {
  for (const fn of Object.values(mockRequest)) {
    fn.mockReset();
  }
  mockRequest.get.mockResolvedValue(answer());
});

describe('the key of a first backup', () => {
  it('is shown once, with its warning, and not again when the page is opened afresh', async () => {
    mockRequest.post.mockResolvedValue({ ok: true, id: 'run-1', newKey: NEW_KEY });
    const first = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
    expect((await screen.findByTestId('backup-key')).textContent).toBe(NEW_KEY);
    expect(screen.getByText(/somewhere that is not this machine/)).toBeTruthy();
    first.unmount();

    open();
    await screen.findByRole('button', { name: 'Back up now' });
    expect(screen.queryByTestId('backup-key')).toBeNull();
  });

  it('is not shown for a backup made with a key that already existed', async () => {
    mockRequest.post.mockResolvedValue({ ok: true, id: 'run-2', newKey: null });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(mockRequest.post).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('backup-key')).toBeNull();
  });
});

describe('a backup that is running', () => {
  it('shows its phase and cannot be started a second time', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ running: { id: 'run-3', startedAt: '2026-11-01T10:00:00Z', phase: 'database' } }),
    );
    open();
    expect(await screen.findByText('Backing up: the database')).toBeTruthy();
    // The running backup's own line holds the one mark; the button is only unavailable.
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeDisabled();
    expect(document.querySelectorAll('[data-button-mark]')).toHaveLength(0);
  });
});

describe('the phase of a running backup', () => {
  it('is worded from its id, and an id the page does not know is plain working', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ running: { id: 'run-4', startedAt: '2026-11-01T10:00:00Z', phase: 'tree:state' } }),
    );
    open();
    expect(await screen.findByText('Backing up: working')).toBeTruthy();
  });
});

describe('the folder and the schedule', () => {
  it('have no Save of their own: a change is held for the one bar and sent to nobody', async () => {
    open();
    const field = await screen.findByLabelText('Folder');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.change(field, { target: { value: '/mnt/copies' } });
    expect(held()).toEqual({ dir: '/mnt/copies' });
    expect(mockRequest.put).not.toHaveBeenCalled();
  });

  it('hold the whole schedule when one part of it changes, and nothing once it is put back', async () => {
    open();
    fireEvent.change(await screen.findByLabelText('Make a copy'), { target: { value: 'day' } });
    expect(held()).toEqual({ schedule: { every: 'day', at: '03:00', weekday: 0, keep: 7 } });
    fireEvent.change(screen.getByLabelText('Make a copy'), { target: { value: 'off' } });
    expect(held()).toBeNull();
  });
});

describe('an installation that cannot make copies', () => {
  it('says why in one sentence and offers nothing to press', async () => {
    mockRequest.get.mockResolvedValue(
      answer({
        supported: false,
        reason: 'Backups need an installation made with Docker Compose.',
      }),
    );
    open();
    expect(
      await screen.findByText('Backups need an installation made with Docker Compose.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull();
  });
});

describe('where the files are kept', () => {
  it('says a copy carries them when they are on this machine', async () => {
    open({});
    expect(await screen.findByTestId('backup-files-host')).toHaveTextContent(
      'Kept on this machine, so every copy carries them.',
    );
    expect(screen.queryByTestId('backup-files-bucket')).toBeNull();
  });

  it('names the bucket and says a copy does not carry the files when they are in one', async () => {
    open({ storage: { files: { kind: 's3', bucket: 'acme-vera-files', region: 'eu-central-1' } } });
    const note = await screen.findByTestId('backup-files-bucket');
    expect(note).toHaveTextContent('acme-vera-files');
    expect(note).toHaveTextContent('eu-central-1');
    expect(note).toHaveTextContent('A copy does not carry them');
    expect(screen.queryByTestId('backup-files-host')).toBeNull();
  });

  it('names the Azure container and says a copy does not carry what is in it', async () => {
    open({ storage: { files: { kind: 'azure-blob', account: 'acmefiles' } } });
    const note = await screen.findByTestId('backup-files-container');
    expect(note).toHaveTextContent('Azure container files');
    expect(note).toHaveTextContent('A copy does not carry them');
    expect(screen.queryByTestId('backup-files-host')).toBeNull();
  });

  it("offers no control to change it: it is the operator's", async () => {
    open({ storage: { files: { kind: 's3', bucket: 'acme-vera-files', region: 'eu-central-1' } } });
    await screen.findByTestId('backup-files-bucket');
    expect(screen.queryByLabelText(/bucket/i)).toBeNull();
  });
});
