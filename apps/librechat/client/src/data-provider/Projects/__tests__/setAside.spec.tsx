import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useProjectPagesQuery, useSetFirstQuestionAside } from '../pages';

function setUp(post: () => Promise<unknown>) {
  const kept = new Set<string>();
  jest.spyOn(request, 'get').mockImplementation(async (address: string) => ({
    project: { access: 'owner' },
    pages: [],
    firstBrief: ![...kept].some((id) => address.includes(`/${id}/`)),
  }));
  jest.spyOn(request, 'post').mockImplementation(async (address: string) => {
    await post();
    kept.add(address.split('/').at(-2) ?? '');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ id }) => ({
      offered: useProjectPagesQuery(id).data?.firstBrief,
      aside: useSetFirstQuestionAside(),
    }),
    { wrapper, initialProps: { id: 'a' } },
  );
}

afterEach(() => jest.restoreAllMocks());

it('puts one project aside and still asks about the next one opened in the same place', async () => {
  const { result, rerender } = setUp(async () => undefined);
  await waitFor(() => expect(result.current.offered).toBe(true));

  act(() => result.current.aside.mutate('a'));
  await waitFor(() => expect(result.current.offered).toBe(false));

  rerender({ id: 'b' });
  await waitFor(() => expect(result.current.offered).toBe(true));
  rerender({ id: 'a' });
  await waitFor(() => expect(result.current.offered).toBe(false));
});

it('asks again when the head did not take it', async () => {
  let refuse: (reason: Error) => void = () => undefined;
  const { result } = setUp(() => new Promise((_done, fail) => (refuse = fail)));
  await waitFor(() => expect(result.current.offered).toBe(true));

  act(() => result.current.aside.mutate('a'));
  await waitFor(() => expect(result.current.offered).toBe(false));
  await act(async () => refuse(new Error('down')));
  await waitFor(() => expect(result.current.offered).toBe(true));
});
