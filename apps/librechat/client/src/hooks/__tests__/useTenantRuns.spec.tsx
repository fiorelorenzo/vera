/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';

import { AuthContext } from '~/hooks/AuthContext';
import type { TAuthContext } from '~/common';
import { NO_CONVERSATION, RUNS_COUNTS_KEY, RUNS_QUERY_KEY } from '../useTenantRunPanel';
import { wasAnsweredHere } from '../answeredHere';
import type { TenantRunSummary } from '../useTenantRunPanel';
import {
  deriveRunStatus,
  groupRuns,
  toTenantRun,
  useConversationAgentCounts,
  useConversationRuns,
  useRunCounts,
  useTenantRunActions,
  useTenantRunsSync,
} from '../useTenantRuns';

const CONVO = 'convo-1';

const run = (over: Partial<TenantRunSummary> = {}): TenantRunSummary => ({
  identifier: 'task-4f2a1c',
  kind: 'task',
  repo: 'assistant',
  subject: 'fix the thing',
  state: 'running',
  waitingOn: null,
  startedAt: '2026-10-15T10:00:00.000Z',
  finishedAt: null,
  exitCode: null,
  ...over,
});

function wrapperFor(client: QueryClient, token: string | undefined = 'jwt') {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={{ token } as unknown as TAuthContext}>
          {children}
        </AuthContext.Provider>
      </QueryClientProvider>
    );
  };
}

/** The startup config the chat mounts with: a tenant with a dispatch layer says so (`dispatchEnabled`),
 * and without it the run index never asks. */
const newClient = (dispatchEnabled = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled });
  return client;
};

describe('deriveRunStatus and groupRuns', () => {
  it('derives the tray status', () => {
    expect(deriveRunStatus(run({ state: 'starting' }))).toBe('running');
    expect(
      deriveRunStatus(
        run({ waitingOn: { question: 'q', options: null, askedAt: 'x', kind: 'question' } }),
      ),
    ).toBe('waiting');
    expect(deriveRunStatus(run({ state: 'finished', exitCode: 0 }))).toBe('finished');
    expect(deriveRunStatus(run({ state: 'done' }))).toBe('finished');
    expect(deriveRunStatus(run({ state: 'finished', exitCode: 2 }))).toBe('failed');
    expect(deriveRunStatus(run({ state: 'failed' }))).toBe('failed');
    expect(deriveRunStatus(run({ state: 'stale' }))).toBe('stopped');
    // A run that was cancelled is stopped, never failed (LOR-1052): 130 is what a cancelled turn exits with.
    expect(deriveRunStatus(run({ state: 'failed', exitCode: 130 }))).toBe('stopped');
  });

  it('carries the pull request address the run record has', () => {
    expect(
      toTenantRun(run({ pullRequest: { number: 7, url: 'https://github.com/a/b/pull/7' } })).prUrl,
    ).toBe('https://github.com/a/b/pull/7');
    expect(toTenantRun(run()).prUrl).toBeNull();
  });

  it('puts a waiting run first, drops ended runs older than a week, and maps the fields', () => {
    const now = Date.parse('2026-10-15T12:00:00.000Z');
    const grouped = groupRuns(
      [
        run({ identifier: 'a', startedAt: '2026-10-15T11:00:00.000Z' }),
        run({
          identifier: 'b',
          startedAt: '2026-10-15T09:00:00.000Z',
          waitingOn: {
            question: 'q',
            options: ['x'],
            askedAt: 'y',
            kind: 'gate',
            gate: { id: 'g', kind: 'gate', options: ['x'] },
          },
        }),
        run({
          identifier: 'c',
          state: 'finished',
          finishedAt: '2026-10-15T11:30:00.000Z',
          report: 'done',
          conversationId: 'cv',
        }),
        run({ identifier: 'old', state: 'finished', finishedAt: '2026-10-05T11:30:00.000Z' }),
      ],
      now,
    );

    expect(grouped.live.map((r) => r.identifier)).toEqual(['b', 'a']);
    expect(grouped.waiting.map((r) => r.identifier)).toEqual(['b']);
    expect(grouped.recent.map((r) => r.identifier)).toEqual(['c']);
    expect(grouped.recent[0]).toMatchObject({
      status: 'finished',
      report: 'done',
      conversationId: 'cv',
      endedAt: '2026-10-15T11:30:00.000Z',
      kind: 'task',
    });
    expect(grouped.runs).toHaveLength(4);
  });
});

describe('groupRuns: what the person already dealt with (LOR-675)', () => {
  const now = Date.parse('2026-10-15T12:00:00.000Z');
  const ended = (identifier: string, over: Partial<TenantRunSummary> = {}) =>
    run({ identifier, state: 'finished', finishedAt: '2026-10-15T11:00:00.000Z', ...over });

  it('drops an ended run that was opened or dismissed, keeps one nobody opened', () => {
    const grouped = groupRuns(
      [
        ended('unseen'),
        ended('opened', { seenAt: '2026-10-15T11:05:00.000Z' }),
        ended('cleared', { dismissedAt: '2026-10-15T11:06:00.000Z' }),
      ],
      now,
    );
    expect(grouped.recent.map((r) => r.identifier)).toEqual(['unseen']);
    expect(grouped.runs).toHaveLength(3);
  });

  it('keeps a result nobody opened for days, up to the week, and no longer', () => {
    const grouped = groupRuns(
      [
        ended('three-days', { finishedAt: '2026-10-12T11:00:00.000Z' }),
        ended('six-days', { finishedAt: '2026-10-09T13:00:00.000Z' }),
        ended('eight-days', { finishedAt: '2026-10-07T11:00:00.000Z' }),
      ],
      now,
    );
    expect(grouped.recent.map((r) => r.identifier)).toEqual(['three-days', 'six-days']);
  });

  it('holds the run on screen even when it is cleared or old, marked seen, and drops it once let go', () => {
    const cleared = ended('shown', { seenAt: '2026-10-15T11:05:00.000Z' });
    const old = ended('shown-old', { finishedAt: '2026-09-01T11:00:00.000Z' });

    const held = groupRuns([cleared, old, ended('other')], now, 'SHOWN');
    expect(held.recent.map((r) => [r.identifier, r.seen])).toEqual([
      ['other', false],
      ['shown', true],
    ]);
    expect(groupRuns([old], now, 'shown-old').recent.map((r) => r.identifier)).toEqual([
      'shown-old',
    ]);
    expect(groupRuns([cleared, ended('other')], now, null).recent.map((r) => r.identifier)).toEqual(
      ['other'],
    );
  });

  it('never hides a run that is going or waiting, whatever its marks say', () => {
    const grouped = groupRuns(
      [run({ identifier: 'busy', seenAt: '2026-10-15T11:05:00.000Z' })],
      now,
    );
    expect(grouped.live.map((r) => r.identifier)).toEqual(['busy']);
  });
});

const AGENTS_CONVO = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const OTHER_CONVO = '9a8b7c6d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';

/** A run of the conversation under test, as the head lists it. */
const own = (identifier: string, over: Partial<TenantRunSummary> = {}) =>
  run({ identifier, conversationId: AGENTS_CONVO, ...over });

describe('useConversationRuns: the runs of one conversation', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  const answering = (rows: () => TenantRunSummary[]) => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => rows(),
    })) as unknown as typeof fetch;
  };

  it('fetches the conversation list with the bearer and groups it, and follows an invalidation', async () => {
    const lists = [[own('a')], [own('a'), own('b')]];
    let call = 0;
    answering(() => lists[Math.min(call++, lists.length - 1)]);
    const client = newClient();

    const { result } = renderHook(() => useConversationRuns(AGENTS_CONVO), {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(result.current.live.map((r) => r.identifier)).toEqual(['a']));
    expect(global.fetch).toHaveBeenCalledWith(`/api/tenant/runs?conversationId=${AGENTS_CONVO}`, {
      headers: { Authorization: 'Bearer jwt' },
    });

    await act(async () => {
      await client.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
    });
    await waitFor(() =>
      expect(result.current.live.map((r) => r.identifier).sort()).toEqual(['a', 'b']),
    );
  });

  it('lists only the rows that name the conversation asked, whatever the answer carried', async () => {
    answering(() => [
      own('mine'),
      own('mine-upper', { conversationId: AGENTS_CONVO.toUpperCase() }),
      run({ identifier: 'theirs', conversationId: OTHER_CONVO }),
      run({ identifier: 'nobodys', conversationId: null }),
      run({ identifier: 'unlabelled' }),
    ]);

    const { result } = renderHook(() => useConversationRuns(AGENTS_CONVO), {
      wrapper: wrapperFor(newClient()),
    });

    await waitFor(() => expect(result.current.runs).toHaveLength(2));
    expect(result.current.runs.map((r) => r.identifier).sort()).toEqual(['mine', 'mine-upper']);
  });

  it('reads the runs that report into no conversation with an unscoped request, and keeps only those', async () => {
    answering(() => [
      run({ identifier: 'cli-1', conversationId: null }),
      run({ identifier: 'cli-2' }),
      run({ identifier: 'chat-1', conversationId: AGENTS_CONVO }),
      run({ identifier: 'chat-2', conversationId: OTHER_CONVO }),
    ]);

    const { result } = renderHook(() => useConversationRuns(NO_CONVERSATION), {
      wrapper: wrapperFor(newClient()),
    });

    await waitFor(() => expect(result.current.runs).toHaveLength(2));
    expect(result.current.runs.map((r) => r.identifier).sort()).toEqual(['cli-1', 'cli-2']);
    expect(global.fetch).toHaveBeenCalledWith('/api/tenant/runs', {
      headers: { Authorization: 'Bearer jwt' },
    });
  });

  it('never asks for a conversation that is not saved yet, even a new one', async () => {
    answering(() => [own('a')]);
    renderHook(() => useConversationRuns('new'), { wrapper: wrapperFor(newClient()) });
    await act(async () => undefined);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([['new'], ['not-a-uuid'], [''], [null], [undefined]])(
    'never asks for %p: it has no agents',
    async (conversationId) => {
      answering(() => [own('a')]);
      const client = newClient();

      const { result } = renderHook(() => useConversationRuns(conversationId), {
        wrapper: wrapperFor(client),
      });
      await act(async () => {
        await client.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
      });

      expect(global.fetch).not.toHaveBeenCalled();
      expect(result.current.runs).toEqual([]);
    },
  );

  it('never asks on a tenant with no dispatch layer', async () => {
    answering(() => [own('a')]);
    const client = newClient(false);

    const { result } = renderHook(() => useConversationRuns(AGENTS_CONVO), {
      wrapper: wrapperFor(client),
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(result.current.runs).toEqual([]);
  });

  it('never asks while the startup config has not arrived', () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    renderHook(() => useConversationRuns(AGENTS_CONVO), { wrapper: wrapperFor(client) });

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('never asks without a token', () => {
    global.fetch = jest.fn() as unknown as typeof fetch;

    renderHook(() => useConversationRuns(AGENTS_CONVO), {
      wrapper: wrapperFor(newClient(), ''),
    });

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('orders the chips: waiting first, then running, then ended and unopened', async () => {
    answering(() => [
      own('done', { state: 'finished', finishedAt: new Date().toISOString() }),
      own('older-run', { startedAt: '2026-10-15T09:00:00.000Z' }),
      own('newer-run', { startedAt: '2026-10-15T11:00:00.000Z' }),
      own('asks', {
        startedAt: '2026-10-15T08:00:00.000Z',
        waitingOn: { question: 'q', options: null, askedAt: 'x', kind: 'question' },
      }),
    ]);

    const { result } = renderHook(() => useConversationRuns(AGENTS_CONVO), {
      wrapper: wrapperFor(newClient()),
    });

    await waitFor(() => expect(result.current.chips).toHaveLength(4));
    expect(result.current.chips.map((r) => r.identifier)).toEqual([
      'asks',
      'newer-run',
      'older-run',
      'done',
    ]);
  });
});

describe('useConversationRuns: ended runs are cleared server-side (LOR-675)', () => {
  const originalFetch = global.fetch;
  const finished = (identifier: string, over: Partial<TenantRunSummary> = {}) =>
    own(identifier, { state: 'finished', finishedAt: new Date().toISOString(), ...over });
  /** A head that answers the list with `list()` and records every POST (and every list read). */
  const head = (
    list: () => TenantRunSummary[],
    clearStatus = 200,
    clearBody: unknown = { ok: true },
  ) => {
    const posts: Array<{ path: string; auth: string | null }> = [];
    const reads: string[] = [];
    global.fetch = jest.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push({
          path,
          auth: (init.headers as Record<string, string>)?.Authorization ?? null,
        });
        return { ok: clearStatus < 400, status: clearStatus, json: async () => clearBody };
      }
      reads.push(path);
      return { ok: true, status: 200, json: async () => list() };
    }) as unknown as typeof fetch;
    return { posts, reads };
  };
  const mount = (held: string | null = null, client = newClient()) =>
    renderHook(() => useConversationRuns(AGENTS_CONVO, held), { wrapper: wrapperFor(client) });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('marks an ended run seen with the bearer, and drops it from recent at once', async () => {
    const { posts } = head(() => [finished('done-1'), finished('done-2')]);
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(2));

    await act(async () => {
      await result.current.markRunSeen('done-1');
    });

    expect(posts).toEqual([{ path: '/api/tenant/runs/done-1/seen', auth: 'Bearer jwt' }]);
    await waitFor(() => expect(result.current.recent.map((r) => r.identifier)).toEqual(['done-2']));
    expect(result.current.chips.map((r) => r.identifier)).toEqual(['done-2']);
  });

  it('refreshes the sidebar counts once the head has heard it', async () => {
    head(() => [finished('done-1')]);
    const client = newClient();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    const { result } = mount(null, client);
    await waitFor(() => expect(result.current.recent).toHaveLength(1));

    await act(async () => {
      await result.current.markRunSeen('done-1');
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: RUNS_COUNTS_KEY });
  });

  it('posts a seen mark once however often it is asked', async () => {
    const { posts } = head(() => [finished('done-1')]);
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(1));

    await act(async () => {
      await Promise.all([
        result.current.markRunSeen('done-1'),
        result.current.markRunSeen('done-1'),
      ]);
      await result.current.markRunSeen('DONE-1');
    });

    expect(posts).toHaveLength(1);
  });

  it('keeps the run on screen listed, as seen, while it is held, and no other', async () => {
    head(() => [finished('done-1'), finished('done-2')]);
    const { result } = mount('done-1');
    await waitFor(() => expect(result.current.recent).toHaveLength(2));

    await act(async () => {
      await result.current.markRunSeen('done-1');
    });

    await waitFor(() =>
      expect(result.current.recent.find((r) => r.identifier === 'done-1')?.seen).toBe(true),
    );
    expect(result.current.recent.find((r) => r.identifier === 'done-2')?.seen).toBe(false);
  });

  it('does not mark a run that is still going, nor clear one', async () => {
    const { posts } = head(() => [own('busy')]);
    const { result } = mount();
    await waitFor(() => expect(result.current.live).toHaveLength(1));

    await act(async () => {
      await result.current.markRunSeen('busy');
      await result.current.dismissRun('busy');
    });

    expect(posts).toEqual([]);
  });

  it('does not post for a run that was already opened', async () => {
    const { posts } = head(() => [finished('done-1', { seenAt: '2026-10-15T11:05:00.000Z' })]);
    const { result } = mount('done-1');
    await waitFor(() => expect(result.current.recent).toHaveLength(1));

    await act(async () => {
      await result.current.markRunSeen('done-1');
    });

    expect(posts).toEqual([]);
  });

  it('dismisses one run and leaves the others and the live one', async () => {
    const { posts } = head(() => [finished('a'), finished('b'), own('busy')]);
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(2));

    await act(async () => {
      await result.current.dismissRun('a');
    });

    expect(posts.at(-1)?.path).toBe('/api/tenant/runs/a/dismiss');
    await waitFor(() => expect(result.current.recent.map((r) => r.identifier)).toEqual(['b']));
    expect(result.current.live.map((r) => r.identifier)).toEqual(['busy']);
  });

  it('gives the run back, refetches and rejects when the head cannot be reached', async () => {
    const { reads } = head(() => [finished('a')], 502, {
      ok: false,
      code: 'unreachable',
      reason: 'down',
    });
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(1));
    const before = reads.length;

    await act(async () => {
      await expect(result.current.markRunSeen('a')).rejects.toMatchObject({
        code: 'unreachable',
      });
    });

    await waitFor(() => expect(reads.length).toBeGreaterThan(before));
    await waitFor(() => expect(result.current.recent.map((r) => r.identifier)).toEqual(['a']));
  });

  it('lets a failed send be tried again', async () => {
    const { posts } = head(() => [finished('a')], 502, { ok: false, code: 'unreachable' });
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(1));

    await act(async () => {
      await result.current.markRunSeen('a').catch(() => undefined);
    });
    await waitFor(() => expect(result.current.recent).toHaveLength(1));
    await act(async () => {
      await result.current.markRunSeen('a').catch(() => undefined);
    });

    expect(posts).toHaveLength(2);
  });

  it.each([
    ['not-found', 404],
    ['live', 409],
  ])('does not fail when there is nothing to clear (%s)', async (code, status) => {
    head(() => [finished('a')], status, { ok: false, code, reason: 'nothing to clear' });
    const { result } = mount();
    await waitFor(() => expect(result.current.recent).toHaveLength(1));

    await act(async () => {
      await expect(result.current.dismissRun('a')).resolves.toBeUndefined();
    });
    await act(async () => {
      await expect(result.current.markRunSeen('a')).resolves.toBeUndefined();
    });
  });
});

describe('useRunCounts and useConversationAgentCounts', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });
  const counts = [
    { conversationId: OTHER_CONVO, live: 1, waiting: 1, unseenEnded: 0 },
    { conversationId: AGENTS_CONVO, live: 0, waiting: 0, unseenEnded: 2 },
  ];
  const answering = (status = 200, body: unknown = counts) => {
    global.fetch = jest.fn(async () => ({
      ok: status < 400,
      status,
      json: async () => body,
    })) as unknown as typeof fetch;
  };

  it('returns the counts in the head order, with a lookup by conversation', async () => {
    answering();

    const { result } = renderHook(() => useRunCounts(), { wrapper: wrapperFor(newClient()) });

    await waitFor(() => expect(result.current.counts).toHaveLength(2));
    expect(result.current.counts.map((c) => c.conversationId)).toEqual([OTHER_CONVO, AGENTS_CONVO]);
    expect(result.current.byConversation.get(AGENTS_CONVO)).toMatchObject({ unseenEnded: 2 });
    expect(global.fetch).toHaveBeenCalledWith('/api/tenant/runs/counts', {
      headers: { Authorization: 'Bearer jwt' },
    });
  });

  it('is empty before the answer, and never asks on a tenant with no dispatch layer', async () => {
    answering();
    const { result } = renderHook(() => useRunCounts(), {
      wrapper: wrapperFor(newClient(false)),
    });
    await act(async () => undefined);

    expect(result.current.counts).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('gives one conversation its own entry, and null for one the head does not list', async () => {
    answering();
    const client = newClient();

    const listed = renderHook(() => useConversationAgentCounts(AGENTS_CONVO), {
      wrapper: wrapperFor(client),
    });
    const unlisted = renderHook(() => useConversationAgentCounts('new'), {
      wrapper: wrapperFor(client),
    });

    await waitFor(() => expect(listed.result.current).toEqual(counts[1]));
    expect(unlisted.result.current).toBeNull();
  });
});

describe('useTenantRunsSync: a dispatch tool result makes the run known', () => {
  const dispatchMessage = (output: unknown, name = 'repo_task_mcp_dispatch') =>
    ({
      messageId: 'a1',
      conversationId: CONVO,
      isCreatedByUser: false,
      content: [{ type: 'tool_call', tool_call: { id: 'call_1', name, args: '{}', output } }],
    }) as unknown as TMessage;

  it('invalidates the runs once per finished dispatch call, and not for a call still running', () => {
    const client = newClient();
    const spy = jest.spyOn(client, 'invalidateQueries');
    renderHook(() => useTenantRunsSync(true), { wrapper: wrapperFor(client) });

    act(() => {
      client.setQueryData([QueryKeys.messages, CONVO], [dispatchMessage(undefined)]);
    });
    expect(spy).not.toHaveBeenCalled();

    act(() => {
      client.setQueryData(
        [QueryKeys.messages, CONVO],
        [dispatchMessage('{"identifier":"task-1"}')],
      );
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });

    act(() => {
      client.setQueryData(
        [QueryKeys.messages, CONVO],
        [dispatchMessage('{"identifier":"task-1"}')],
      );
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('ignores a tool of another server', () => {
    const client = newClient();
    const spy = jest.spyOn(client, 'invalidateQueries');
    renderHook(() => useTenantRunsSync(true), { wrapper: wrapperFor(client) });

    act(() => {
      client.setQueryData(
        [QueryKeys.messages, CONVO],
        [dispatchMessage('x', 'list_issues_mcp_linear')],
      );
    });

    expect(spy).not.toHaveBeenCalled();
  });

  it('survives a message paused on an approval: holes in content and a part with no tool_call', () => {
    const client = newClient();
    const spy = jest.spyOn(client, 'invalidateQueries');
    renderHook(() => useTenantRunsSync(true), { wrapper: wrapperFor(client) });
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, { type: 'tool_call' }, null, { type: 'text', text: 'x' }];
    const paused = {
      messageId: 'a2',
      conversationId: CONVO,
      content: sparse,
    } as unknown as TMessage;

    act(() => {
      client.setQueryData([QueryKeys.messages, CONVO], [undefined, paused]);
    });
    expect(spy).not.toHaveBeenCalled();

    act(() => {
      client.setQueryData(
        [QueryKeys.messages, CONVO],
        [paused, dispatchMessage('{"identifier":"task-2"}')],
      );
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('useTenantRunActions', () => {
  const originalFetch = global.fetch;
  const ok = (body: unknown = { ok: true }) => ({ ok: true, status: 200, json: async () => body });
  const refused = (status: number, body: unknown) => ({
    ok: false,
    status,
    json: async () => body,
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  type Init = { headers: Record<string, string>; body: string };
  const okMock = () => jest.fn(async (_url: string, _init: Init) => ok());
  const bodyOf = (mock: jest.Mock, call: number) => JSON.parse(mock.mock.calls[call][1].body);

  it('answers a question by option position with the bearer and an idempotency key', async () => {
    const fetchMock = okMock();
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });

    await act(async () => {
      await result.current.answer('task-4f2a1c', { questionId: 'q1', optionIndex: 1 });
    });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/tenant/runs/task-4f2a1c/answer');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer jwt');
    expect(bodyOf(fetchMock, 0)).toMatchObject({ questionId: 'q1', optionIndex: 1 });
    expect(bodyOf(fetchMock, 0).idempotencyKey).toEqual(expect.any(String));
  });

  it('reuses the key when the same tap is retried after a failure, and takes a new one after a success', async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(ok());
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });
    const tap = () => result.current.answer('r', { questionId: 'q1', answer: 'wait' });

    await act(async () => {
      await expect(tap()).rejects.toMatchObject({ code: 'unreachable' });
    });
    await act(async () => {
      await tap();
    });
    await act(async () => {
      await tap();
    });

    expect(bodyOf(fetchMock, 0).idempotencyKey).toBe(bodyOf(fetchMock, 1).idempotencyKey);
    expect(bodyOf(fetchMock, 2).idempotencyKey).not.toBe(bodyOf(fetchMock, 1).idempotencyKey);
  });

  it('resolves a gate by option position', async () => {
    const fetchMock = okMock();
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });

    await act(async () => {
      await result.current.resolveGate('LOR-9', 'gate_1', 0);
    });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/tenant/runs/LOR-9/gate/gate_1');
    expect(bodyOf(fetchMock, 0)).toMatchObject({ optionIndex: 0 });
    expect(wasAnsweredHere('gate_1')).toBe(true);
  });

  it.each([
    [409, { ok: false, code: 'stale', reason: 'gone' }, 'stale'],
    [410, { ok: false, code: 'expired', reason: 'moved on' }, 'expired'],
    [403, { ok: false, code: 'disabled', reason: 'off' }, 'disabled'],
    [401, null, 'unauthorized'],
  ])('rejects a %i with the code %s', async (status, body, code) => {
    global.fetch = jest.fn(async () => refused(status, body)) as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });

    await act(async () => {
      await expect(
        result.current.answer('r', { questionId: 'q', optionIndex: 0 }),
      ).rejects.toMatchObject({ name: 'TenantRunActionError', code, status });
    });
  });

  it("resolves a handoff gate to the profile whose screen it opens, and takes nothing that is not a profile's name", async () => {
    const openSpy = jest.spyOn(window, 'open');
    global.fetch = jest.fn(async () =>
      ok({ ok: true, profile: 'personal' }),
    ) as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });

    await act(async () => {
      await expect(result.current.gateScreenProfile('LOR-9', 'gate_1')).resolves.toBe('personal');
    });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/tenant/runs/LOR-9/gate/gate_1/link',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(openSpy).not.toHaveBeenCalled();

    // An address, or anything that is not a plain profile name, is refused: the value goes into the app's own address.
    for (const body of [
      {
        ok: true,
        url: 'http://100.1.1.1:8330/h/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10/AbCdEfGhIjKlMnOpQrStUv',
      },
      { ok: true, profile: 'https://evil.example/' },
      { ok: true, profile: 'Per sonal' },
      { ok: true },
    ]) {
      global.fetch = jest.fn(async () => ok(body)) as unknown as typeof fetch;
      await act(async () => {
        await expect(result.current.gateScreenProfile('LOR-9', 'gate_1')).rejects.toMatchObject({
          code: 'no-link',
        });
      });
    }

    global.fetch = jest.fn(async () =>
      refused(409, { ok: false, code: 'answered' }),
    ) as unknown as typeof fetch;
    await act(async () => {
      await expect(result.current.gateScreenProfile('LOR-9', 'gate_1')).rejects.toMatchObject({
        code: 'answered',
      });
    });
    openSpy.mockRestore();
  });
  it('stops a run with the bearer, on its own path, and refetches the runs', async () => {
    const fetchMock = okMock();
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = newClient();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useTenantRunActions(), { wrapper: wrapperFor(client) });

    await act(async () => {
      await result.current.stop('task 9/x');
    });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/tenant/runs/task%209%2Fx/stop');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer jwt');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
  });

  it('writes to an agent with the note and a key, and sends a failed note again under the same key', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(refused(502, { ok: false, code: 'unreachable' }))
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(ok());
    global.fetch = fetchMock as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });

    await act(async () => {
      await expect(result.current.message('task-1', 'keep it at 30')).rejects.toMatchObject({
        code: 'unreachable',
      });
    });
    await act(async () => {
      await result.current.message('task-1', 'keep it at 30');
    });
    await act(async () => {
      await result.current.message('task-1', 'keep it at 30');
    });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/tenant/runs/task-1/message');
    expect(bodyOf(fetchMock, 0)).toMatchObject({ text: 'keep it at 30' });
    expect(bodyOf(fetchMock, 0).idempotencyKey).toBe(bodyOf(fetchMock, 1).idempotencyKey);
    expect(bodyOf(fetchMock, 2).idempotencyKey).not.toBe(bodyOf(fetchMock, 1).idempotencyKey);
  });

  it('retries a run and resolves to the assignment it started', async () => {
    global.fetch = jest.fn(async () =>
      ok({ ok: true, identifier: 'task-new' }),
    ) as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });
    let started = '';
    await act(async () => {
      started = await result.current.retry('task-old');
    });
    expect(started).toBe('task-new');
  });

  it('rejects with the head’s own reason when an action is refused', async () => {
    global.fetch = jest.fn(async () =>
      refused(404, { ok: false, code: 'not-found', reason: 'no assignment recorded' }),
    ) as unknown as typeof fetch;
    const { result } = renderHook(() => useTenantRunActions(), {
      wrapper: wrapperFor(newClient()),
    });
    await act(async () => {
      await expect(result.current.stop('task-9')).rejects.toMatchObject({
        code: 'not-found',
        status: 404,
      });
    });
  });
});
