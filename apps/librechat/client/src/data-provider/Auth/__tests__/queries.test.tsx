import React from 'react';
import { RecoilRoot } from 'recoil';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useGetUserQuery } from '../queries';

const mockGetUser = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getUser: (...args: unknown[]) => mockGetUser(...args) },
  };
});

const user = { id: 'user-1', email: 'person@example.com' };

const setup = () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </RecoilRoot>
  );
  return renderHook(() => useGetUserQuery({ retryDelay: 0 }), { wrapper });
};

/** The failed user query is what signs a person out and shows the login page. */
describe('the signed-in user query', () => {
  beforeEach(() => mockGetUser.mockReset());

  it('survives a request the network dropped: the person stays signed in', async () => {
    mockGetUser
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValue(user);
    const { result } = setup();
    await waitFor(() => expect(result.current.data).toEqual(user));
    expect(result.current.isError).toBe(false);
    expect(mockGetUser).toHaveBeenCalledTimes(3);
  });

  it('gives up on a network that stays down instead of retrying for ever', async () => {
    mockGetUser.mockRejectedValue(new Error('Network Error'));
    const { result } = setup();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mockGetUser).toHaveBeenCalledTimes(4);
  });

  it('treats an answer from the server as final: a 401 is not retried', async () => {
    mockGetUser.mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { response: { status: 401 } }),
    );
    const { result } = setup();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mockGetUser).toHaveBeenCalledTimes(1);
  });
});
