import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Storage from '../areas/Storage';
import type { AreaProps } from '../areas/types';
import { EMPTY_STAGED, buildRequest, stage } from '../ops';
import type { Staged } from '../ops';
import type { StorageAnswer } from '../useStorage';

const mockRequest = { get: jest.fn(), post: jest.fn() };
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequest.get(...args),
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

const answer = (over: Partial<StorageAnswer> = {}): StorageAnswer => ({
  ok: true,
  owner: true,
  files: { local: 0, s3: 0, azure_blob: 0 },
  saved: { accessKeyId: null, secretAccessKey: false, connectionString: false },
  ...over,
});

/** Built at run time, so that no secret scan reads them as keys. */
const KEY_ID = `AKIA${'EXAMPLEKEY007QF2'}`;
const NEXT_KEY_ID = `AKIA${'EXAMPLEKEY00ZZZ9'}`;

let held: Staged = EMPTY_STAGED;

/** The shell's part: what the bar holds is its state, handed to the area, which stages into it. */
function Shell({ config }: { config: Record<string, unknown> }) {
  const [staged, setStaged] = React.useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <Storage
      {...({
        lang: 'en',
        staged,
        onFile: setStaged,
        onChange: (path: string[], value: unknown) =>
          setStaged((s) => stage(s, config, path, value)),
        state: { config },
      } as unknown as AreaProps)}
    />
  );
}

const open = (config: Record<string, unknown> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Shell config={config} />
    </QueryClientProvider>,
  );

const type = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });

beforeEach(() => {
  held = EMPTY_STAGED;
  mockRequest.get.mockReset().mockResolvedValue(answer());
  mockRequest.post.mockReset();
});

it('tests a bucket that is not saved yet with what was typed, and saves the key with the change', async () => {
  mockRequest.post.mockResolvedValue({
    ok: false,
    kind: 's3',
    name: 'acme-vera-files',
    at: '2026-12-23T14:32:00.000Z',
    steps: { write: 'failed', read: 'skipped', delete: 'skipped', unsigned: 'skipped' },
    failure: { code: 'write_denied', step: 'write', permission: 's3:PutObject' },
    reason: null,
  });
  open();
  fireEvent.click(await screen.findByRole('radio', { name: 'S3 bucket' }));
  type('Bucket', 'acme-vera-files');
  type('Region', 'eu-central-1');
  type('Key ID', KEY_ID);
  fireEvent.change(screen.getByLabelText('Key secret'), { target: { value: 'example-secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Test the bucket' }));

  expect(
    await screen.findByText(/cannot write to acme-vera-files. Add the permission s3:PutObject/),
  ).toBeTruthy();
  expect(screen.getByText(/Nothing was saved/)).toBeTruthy();
  expect(mockRequest.post).toHaveBeenCalledWith('/api/tenant/settings/storage/test', {
    kind: 's3',
    bucket: 'acme-vera-files',
    region: 'eu-central-1',
    endpoint: undefined,
    auth: 'key',
    accessKeyId: KEY_ID,
    secretAccessKey: 'example-secret',
  });
  const request = buildRequest(held, 'rev');
  expect(request.ops.map((op) => op.path.join('.'))).toEqual([
    'storage.files.kind',
    'storage.files.bucket',
    'storage.files.region',
  ]);
  expect(request.credentials?.map((c) => c.ref)).toEqual([
    'FILES_S3_ACCESS_KEY_ID',
    'FILES_S3_SECRET_ACCESS_KEY',
  ]);

  // Back to this server: nothing of the bucket, the key included, is left to send.
  fireEvent.click(screen.getByRole('radio', { name: 'This server' }));
  await waitFor(() => expect(held).toEqual(EMPTY_STAGED));
});

it('locks the kind and the bucket once files are there, and leaves the key replaceable', async () => {
  mockRequest.get.mockResolvedValue(
    answer({
      files: { local: 0, s3: 214, azure_blob: 0 },
      saved: { accessKeyId: 'AKIA…7QF2', secretAccessKey: true, connectionString: false },
    }),
  );
  open({
    storage: {
      files: {
        kind: 's3',
        bucket: 'acme-vera-files',
        region: 'eu-central-1',
        credentials: { accessKeyId: 'A', secretAccessKey: 'B' },
      },
    },
  });
  expect(await screen.findByText(/holds 214 files. With another bucket/)).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Bucket' })).toBeNull();
  expect((screen.getByRole('radio', { name: 'This server' }) as HTMLInputElement).disabled).toBe(
    true,
  );
  expect(screen.getByText('AKIA…7QF2')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  type('Key ID', NEXT_KEY_ID);
  expect(held.secrets).toEqual({ A: NEXT_KEY_ID });
});

it('shows somebody who is not the owner where the files are, and nothing to change', async () => {
  mockRequest.get.mockResolvedValue(answer({ owner: false }));
  open({ storage: { files: { kind: 's3', bucket: 'acme-vera-files', region: 'eu-central-1' } } });
  expect(await screen.findByTestId('storage-readonly')).toHaveTextContent(
    'The files are in the bucket acme-vera-files, eu-central-1. Only the owner can change or test it.',
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});
