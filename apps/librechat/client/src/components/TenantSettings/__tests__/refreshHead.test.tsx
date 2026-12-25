import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { useAccountAccess, useRemoveAccount } from '../accounts/useAccounts';
import { useJob, useSaveChange } from '../useTenantSettings';

const mockRequest = { get: jest.fn(), put: jest.fn(), post: jest.fn(), delete: jest.fn() };
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequest.get(...args),
    put: (...args: unknown[]) => mockRequest.put(...args),
    post: (...args: unknown[]) => mockRequest.post(...args),
    delete: (...args: unknown[]) => mockRequest.delete(...args),
  },
}));

/** The startup config as the chat caches it: the model picker's groups come from here (`modelChoices`). */
const CONFIG_KEY = [QueryKeys.startupConfig, true, 'default'];

/**
 * The config is in the cache with no component watching it, as when the person is on the Settings page and the chat's picker is not
 * mounted: the chat reads it with `refetchOnMount: false`, so only a fetch made now gives it the new groups.
 */
const setup = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetchConfig = jest.fn().mockResolvedValue({ modelChoices: [] });
  await client.fetchQuery(CONFIG_KEY, fetchConfig);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const refetched = () => fetchConfig.mock.calls.length > 1;
  return { wrapper, refetched };
};

beforeEach(() => jest.clearAllMocks());

describe('what the chat holds from the head follows Settings', () => {
  it('an account given to the person makes the picker read its groups again', async () => {
    const { wrapper, refetched } = await setup();
    mockRequest.put.mockResolvedValue({ id: 'claude-a.json', name: null, grants: [] });
    const { result } = renderHook(useAccountAccess, { wrapper });
    expect(refetched()).toBe(false);
    await act(async () => {
      await result.current.mutateAsync({ id: 'claude-a.json', grants: [] });
    });
    await waitFor(() => expect(refetched()).toBe(true));
  });

  it('an account removed does too', async () => {
    const { wrapper, refetched } = await setup();
    mockRequest.delete.mockResolvedValue({});
    const { result } = renderHook(useRemoveAccount, { wrapper });
    await act(async () => {
      await result.current.mutateAsync('claude-a.json');
    });
    await waitFor(() => expect(refetched()).toBe(true));
  });

  it('a Settings job is read again only once it has ended', async () => {
    const { wrapper, refetched } = await setup();
    mockRequest.get.mockResolvedValueOnce({ id: 'j1', status: 'running', steps: [] });
    const { result } = renderHook(() => useJob('j1'), { wrapper });
    await waitFor(() => expect(result.current.data?.status).toBe('running'));
    expect(refetched()).toBe(false);

    mockRequest.get.mockResolvedValueOnce({ id: 'j1', status: 'done', steps: [] });
    await waitFor(() => expect(result.current.data?.status).toBe('done'), { timeout: 4000 });
    await waitFor(() => expect(refetched()).toBe(true));
  });

  it.each([
    ['restarts nothing reads it again at once', 'live', true],
    ['restarts the head waits for its job', 'render', false],
  ])('a saved change that %s', async (_name, restart, now) => {
    const { wrapper, refetched } = await setup();
    mockRequest.post.mockResolvedValue({ unchanged: false, revision: 'r2', restart });
    const { result } = renderHook(useSaveChange, { wrapper });
    act(() => result.current.mutate({ ops: [], expectedRevision: 'r1' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(refetched()).toBe(now);
  });
});
