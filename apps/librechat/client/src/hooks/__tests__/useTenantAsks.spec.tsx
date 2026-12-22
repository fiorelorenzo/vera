/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import type { TAuthContext } from '~/common';
import { TenantAskError, useTenantAsks } from '../useTenantAsks';

const GATE = 'gate-0a1b2c3d-0000-4000-8000-000000000001';
/** A value no other string in this file contains: the assertions look for it everywhere it must not be. */
const CANARY = 'Zq9-canary-PASSWORD-7731';

function setup({ escalationEnabled = true, token = 'jwt' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { escalationEnabled });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ token } as unknown as TAuthContext}>
        {children}
      </AuthContext.Provider>
    </QueryClientProvider>
  );
  return { client, ...renderHook(() => useTenantAsks(), { wrapper }) };
}

const reply = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);

let fetchMock: jest.Mock;
beforeEach(() => {
  fetchMock = jest.fn((url: string) =>
    url === '/api/tenant/asks' ? reply(200, { ok: true, asks: [] }) : reply(200, { ok: true }),
  );
  (globalThis as { fetch: unknown }).fetch = fetchMock;
});

describe('useTenantAsks', () => {
  it('lists the signed-in person’s open questions with the session token', async () => {
    fetchMock.mockImplementation(() =>
      reply(200, { ok: true, asks: [{ id: GATE, kind: 'password', status: 'pending' }] }),
    );
    const { result } = setup();
    await waitFor(() => expect(result.current.asks).toHaveLength(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('/api/tenant/asks');
    expect(init.headers.Authorization).toBe('Bearer jwt');
  });

  it('never asks where the deployment has no escalation service, or before there is a session', async () => {
    setup({ escalationEnabled: false });
    setup({ token: '' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the typed value to the secret route as the body, and nowhere else', async () => {
    const { result } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {
      await result.current.submitSecret(GATE, CANARY);
    });
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/secret')) as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ];
    expect(post[0]).toBe(`/api/tenant/asks/${GATE}/secret`);
    expect(post[1].method).toBe('POST');
    expect(JSON.parse(post[1].body)).toEqual({ value: CANARY });
    expect(post[1].headers.Authorization).toBe('Bearer jwt');
    expect(post[0]).not.toContain(CANARY);
    // Not in the list's cache either.
    expect(JSON.stringify(result.current.asks)).not.toContain(CANARY);
  });

  it('turns a refusal into an error carrying the service’s code, with no value in its message', async () => {
    const { result } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fetchMock.mockImplementationOnce(() =>
      reply(422, { ok: false, code: 'badValue', reason: 'that value cannot be used' }),
    );
    let error: unknown;
    await act(async () => {
      error = await result.current.submitSecret(GATE, CANARY).catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(TenantAskError);
    expect((error as TenantAskError).code).toBe('badValue');
    expect((error as TenantAskError).status).toBe(422);
    expect((error as TenantAskError).message).not.toContain(CANARY);
  });

  it('reports a request that did not reach the head as unreachable', async () => {
    const { result } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    let error: unknown;
    await act(async () => {
      error = await result.current.cancelSecret(GATE).catch((e: unknown) => e);
    });
    expect((error as TenantAskError).code).toBe('unreachable');
  });

  const hold = { action: 'accept' as const, content: { answer: 'hold' } };

  it('answers a gate with its envelope, and a retry after a failure carries the same idempotency key', async () => {
    const { result } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    await act(async () => {
      await result.current.answerGate(GATE, hold).catch(() => undefined);
    });
    await act(async () => {
      await result.current.answerGate(GATE, hold);
    });
    const bodies = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/answer'))
      .map(([, init]) => JSON.parse((init as { body: string }).body) as Record<string, unknown>);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject(hold);
    expect(bodies[0].idempotencyKey).toBe(bodies[1].idempotencyKey);
    // Once it landed, the next tap is a new answer with a new key.
    await act(async () => {
      await result.current.answerGate(GATE, hold);
    });
    const keys = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/answer'))
      .map(
        ([, init]) =>
          (JSON.parse((init as { body: string }).body) as { idempotencyKey: string })
            .idempotencyKey,
      );
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('sends typed text as the envelope’s answer', async () => {
    const { result } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {
      await result.current.answerGate(GATE, {
        action: 'accept',
        content: { answer: 'use the second account' },
      });
    });
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/answer')) as [
      string,
      { body: string },
    ];
    expect(JSON.parse(post[1].body)).toMatchObject({
      content: { answer: 'use the second account' },
    });
  });
});
