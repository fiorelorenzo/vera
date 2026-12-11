import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoveConnectorDialog } from '../connectors/RemoveConnectorDialog';
import type { SettingsState } from '../types';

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

const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const account = {
  name: 'gws-work',
  title: 'Google Workspace Work',
  transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8771/mcp' },
  auth: { kind: 'none' },
  hosted: {
    kind: 'google-workspace',
    clientFile: 'google-client-gws-work.secret',
    email: 'a@b.org',
  },
};
const linear = {
  name: 'linear',
  title: 'Linear',
  transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
  auth: { kind: 'oauth' },
};
const state: SettingsState = {
  revision: 'r1',
  config: {
    voices: [{ id: 'chat', label: { en: 'Chat' }, servers: ['gws-work', 'linear'] }],
    servers: [account, linear],
    roles: [],
    credentials: {},
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.write'],
};

const remove = async (name: string) => {
  const onJob = jest.fn();
  const onClose = jest.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RemoveConnectorDialog name={name} state={state} lang="en" onClose={onClose} onJob={onJob} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Remove it' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  return onJob;
};

beforeEach(() => {
  jest.resetAllMocks();
  mockPost.mockResolvedValue({ unchanged: false, revision: 'r2', job: { id: 'job-9' } });
  mockDelete.mockResolvedValue({ removed: true });
});

describe('removing a connector', () => {
  it('takes the client file of a Google account back once the change that dropped it was accepted', async () => {
    const onJob = await remove('gws-work');
    expect(mockPost).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete).toHaveBeenCalledWith('/api/tenant/settings/google-accounts/client/gws-work');
    expect(mockPost.mock.invocationCallOrder[0]).toBeLessThan(
      mockDelete.mock.invocationCallOrder[0],
    );
    expect(onJob).toHaveBeenCalledWith('job-9');
  });

  it('leaves the file alone when the change was refused', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPost.mockRejectedValueOnce(
      Object.assign(new Error('no'), { response: { status: 409, data: {} } }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RemoveConnectorDialog
          name="gws-work"
          state={state}
          lang="en"
          onClose={jest.fn()}
          onJob={jest.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('never calls it for another connector', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await remove('linear');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
