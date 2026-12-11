import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { AuthContext } from '~/hooks/AuthContext';
import useRunEvents from '../useRunEvents';

const mockStream = jest.fn();
jest.mock('~/hooks/useTenantRunPanel', () => ({
  useTenantRunStream: (...args: unknown[]) => mockStream(...args),
}));

const stream = (rows: unknown[] = [], status = 'live') => ({
  status,
  rows,
  plan: [],
  usage: null,
  liveUsage: null,
  lines: [],
  waitingOn: null,
  exitCode: null,
  report: null,
});

const event = (seq: number) => ({ seq, type: 'message', text: `m${seq}` });
const page = (from: number, to: number, more: boolean) => ({
  ok: true,
  events: Array.from({ length: to - from + 1 }, (_, i) => event(from + i)),
  nextCursor: to,
  more,
  finished: !more,
});
const answer = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response);

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <AuthContext.Provider value={{ token: 'tok' } as never}>{children}</AuthContext.Provider>
);

const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  mockStream.mockReset();
  mockStream.mockReturnValue(stream());
  (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
});

it('pages forward from the start until the server has no more, sending the cursor each time', async () => {
  fetchMock
    .mockReturnValueOnce(answer(page(1, 3, true)))
    .mockReturnValueOnce(answer(page(4, 5, false)));
  const { result } = renderHook(() => useRunEvents('task-1', false), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  const urls = fetchMock.mock.calls.map((call) => String(call[0]));
  expect(urls[0]).toContain('/api/tenant/runs/task-1/events?cursor=0');
  expect(urls[1]).toContain('cursor=3');
  expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok');
});

it('follows a live run: a change on its stream asks again from the cursor and appends', async () => {
  fetchMock.mockReturnValueOnce(answer(page(1, 2, false)));
  const { result, rerender } = renderHook(() => useRunEvents('task-1', true), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  fetchMock.mockReturnValueOnce(answer(page(3, 4, false)));
  mockStream.mockReturnValue(stream([{ id: 'x' }]));
  rerender();
  await waitFor(() => expect(result.current.events).toHaveLength(4));
  expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('cursor=2');
  expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
});

it('reads once more when the run ends, so the last events are not lost', async () => {
  fetchMock.mockReturnValueOnce(answer(page(1, 2, false)));
  const { result, rerender } = renderHook(({ live }) => useRunEvents('task-1', live), {
    wrapper,
    initialProps: { live: true },
  });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  fetchMock.mockReturnValueOnce(answer(page(3, 3, false)));
  rerender({ live: false });
  await waitFor(() => expect(result.current.events).toHaveLength(3));
});

it('says a run the person does not own is missing, and a failing server is an error that retry reads again', async () => {
  fetchMock.mockReturnValueOnce(answer({ ok: false, code: 'not-found' }, 404));
  const gone = renderHook(() => useRunEvents('task-9', false), { wrapper });
  await waitFor(() => expect(gone.result.current.status).toBe('missing'));

  fetchMock.mockReturnValueOnce(answer({}, 502));
  const broken = renderHook(() => useRunEvents('task-1', false), { wrapper });
  await waitFor(() => expect(broken.result.current.status).toBe('error'));
  fetchMock.mockReturnValueOnce(answer(page(1, 1, false)));
  act(() => broken.result.current.retry());
  await waitFor(() => expect(broken.result.current.status).toBe('ready'));
  expect(broken.result.current.events).toHaveLength(1);
});
