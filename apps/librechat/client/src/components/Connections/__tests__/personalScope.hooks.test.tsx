import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { PersonalScope } from '~/components/TenantSettings/personalScope';
import {
  useBrowsers,
  useConfirmAccount,
  useTestConnector,
} from '~/components/TenantSettings/useBrowsers';
import { useJob, useSaveChange, useUndo } from '~/components/TenantSettings/useTenantSettings';
import { useConnections } from '../useConnections';

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const BASE = '/api/tenant/settings';

const withClient = (personal: boolean) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      {personal ? <PersonalScope>{children}</PersonalScope> : children}
    </QueryClientProvider>
  );
  return { client, wrapper };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ id: 'job-1', status: 'done', browsers: [] });
  mockPost.mockResolvedValue({ unchanged: false, revision: 'rev-2' });
});

describe('the Connections page reads its own state', () => {
  it('asks GET /connections under the Settings cache key, and only when enabled', async () => {
    mockGet.mockResolvedValue({ revision: 'rev-1', mine: [], signIns: [] });
    const off = withClient(true);
    renderHook(() => useConnections(false), { wrapper: off.wrapper });
    expect(mockGet).not.toHaveBeenCalled();

    const on = withClient(true);
    const view = renderHook(() => useConnections(true), { wrapper: on.wrapper });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(`${BASE}/connections`);
    expect(on.client.getQueryState(['tenant-settings', 'connections'])?.status).toBe('success');
  });
});

describe('the shared hooks in the personal scope', () => {
  it('posts a change to /connections/changes, and to /changes without the scope', async () => {
    const mine = withClient(true);
    const personal = renderHook(() => useSaveChange(), { wrapper: mine.wrapper });
    await act(async () => {
      await personal.result.current.mutateAsync({ ops: [], expectedRevision: 'rev-1' });
    });
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/connections/changes`, {
      ops: [],
      expectedRevision: 'rev-1',
    });

    const admin = withClient(false);
    const shared = renderHook(() => useSaveChange(), { wrapper: admin.wrapper });
    await act(async () => {
      await shared.result.current.mutateAsync({ ops: [], expectedRevision: 'rev-1' });
    });
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/changes`, {
      ops: [],
      expectedRevision: 'rev-1',
    });
  });

  it('polls the job of the person own change, from /connections/jobs/:id', async () => {
    const mine = withClient(true);
    const personal = renderHook(() => useJob('job-1'), { wrapper: mine.wrapper });
    await waitFor(() => expect(personal.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenLastCalledWith(`${BASE}/connections/jobs/job-1`);

    const admin = withClient(false);
    const shared = renderHook(() => useJob('job-1'), { wrapper: admin.wrapper });
    await waitFor(() => expect(shared.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenLastCalledWith(`${BASE}/jobs/job-1`);
  });

  it('takes a change back at /connections/undo, and at /undo without the scope', async () => {
    const mine = withClient(true);
    const personal = renderHook(() => useUndo(), { wrapper: mine.wrapper });
    await act(async () => {
      await personal.result.current.mutateAsync({ commit: 'rev-2' });
    });
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/connections/undo`, { commit: 'rev-2' });

    const admin = withClient(false);
    const shared = renderHook(() => useUndo(), { wrapper: admin.wrapper });
    await act(async () => {
      await shared.result.current.mutateAsync({ commit: 'rev-2' });
    });
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/undo`, { commit: 'rev-2' });
  });

  it('reads the person own browsers at /connections/browsers, kept apart from the Settings list', async () => {
    mockGet.mockResolvedValue({ enabled: true, canCreate: true, profiles: [] });
    const mine = withClient(true);
    const personal = renderHook(() => useBrowsers(true), { wrapper: mine.wrapper });
    await waitFor(() => expect(personal.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenLastCalledWith(`${BASE}/connections/browsers`);
    expect(mine.client.getQueryState(['tenant-settings', 'browsers', 'mine'])).toBeDefined();
    expect(mine.client.getQueryState(['tenant-settings', 'browsers'])).toBeUndefined();

    const admin = withClient(false);
    const shared = renderHook(() => useBrowsers(true), { wrapper: admin.wrapper });
    await waitFor(() => expect(shared.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenLastCalledWith(`${BASE}/browsers`);
  });
});

describe('what a change refreshes', () => {
  it('a profile call and the test of a saved connector read the Connections state again', async () => {
    const { client, wrapper } = withClient(true);
    const spy = jest.spyOn(client, 'invalidateQueries');
    const confirm = renderHook(() => useConfirmAccount(), { wrapper });
    mockPost.mockResolvedValue({ profile: {} });
    await act(async () => {
      await confirm.result.current.mutateAsync({ name: 'work', host: 'github.com' });
    });
    expect(spy).toHaveBeenCalledWith(['tenant-settings', 'connections']);
    expect(spy).toHaveBeenCalledWith(['tenant-settings', 'browsers']);

    spy.mockClear();
    const test = renderHook(() => useTestConnector(), { wrapper });
    mockPost.mockResolvedValue({ ok: true, tools: 2 });
    await act(async () => {
      await test.result.current.mutateAsync({ server: 'notes' });
    });
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/connectors/test`, { server: 'notes' });
    expect(spy).toHaveBeenCalledWith(['tenant-settings', 'connections']);
  });

  it('a change from the personal scope refreshes everything under the Settings key, the Connections state with it', async () => {
    const { client, wrapper } = withClient(true);
    const spy = jest.spyOn(client, 'invalidateQueries');
    const save = renderHook(() => useSaveChange(), { wrapper });
    await act(async () => {
      await save.result.current.mutateAsync({ ops: [], expectedRevision: 'rev-1' });
    });
    expect(spy).toHaveBeenCalledWith(['tenant-settings']);
  });
});
