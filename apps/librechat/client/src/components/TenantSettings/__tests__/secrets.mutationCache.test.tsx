import React from 'react';
import { inspect } from 'util';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { errorStatus, useSaveChange, useSetCredential, useTestModel } from '../useTenantSettings';
import { useDiscover } from '../connectors/wizard/api';
import { useImportCookies, usePreviewCookies, useTestConnector } from '../useBrowsers';
import { useCompleteSignIn } from '../accounts/useAccounts';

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

/** Built at run time: a typed key, a client secret, a token, a cookie file, a pasted code. It is nowhere in the source as one string. */
const TYPED = `typed-${'k'.repeat(24)}-${'9'.repeat(6)}`;

type Settled = { error: unknown; sent: unknown };
type Path = {
  name: string;
  /** Sends the secret through the hook and answers what the hook shows afterwards (its error). */
  run: (client: QueryClient) => Promise<Settled>;
};

const wrapperFor = (client: QueryClient) =>
  function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };

/** Drives a hook that answers like a mutation: `mutateAsync(body)` and `error`. */
const viaMutateAsync =
  <Body,>(
    use: () => { mutateAsync: (body: Body) => Promise<unknown>; error: unknown },
    body: Body,
  ) =>
  async (client: QueryClient): Promise<Settled> => {
    const { result } = renderHook(use, { wrapper: wrapperFor(client) });
    await act(async () => {
      await result.current.mutateAsync(body).catch(() => undefined);
    });
    return { error: result.current.error, sent: body };
  };

const PATHS: Path[] = [
  {
    name: 'a credential set on its own (useSetCredential)',
    run: viaMutateAsync(useSetCredential, { ref: 'PROVIDER_KEY', value: TYPED }),
  },
  {
    name: 'a change that carries a credential (useSaveChange: wizards, provider add, key replace)',
    run: viaMutateAsync(useSaveChange, {
      ops: [],
      credentials: [{ ref: 'NOTION_KEY', action: 'set', value: TYPED }],
      expectedRevision: 'rev-1',
    }),
  },
  {
    name: 'a draft provider key tested (useTestModel)',
    run: viaMutateAsync(useTestModel, { kind: 'openai', model: 'gpt-x', key: TYPED }),
  },
  {
    name: 'a connector key tested (useTestConnector)',
    run: viaMutateAsync(useTestConnector, { catalog: 'notion', key: TYPED }),
  },
  {
    name: 'a connector address probed with its key (useDiscover)',
    run: viaMutateAsync(useDiscover, { url: 'https://mcp.example.com', key: TYPED }),
  },
  {
    name: 'a cookie file previewed (usePreviewCookies)',
    run: viaMutateAsync(usePreviewCookies, { name: 'work', text: TYPED }),
  },
  {
    name: 'a cookie file imported (useImportCookies)',
    run: viaMutateAsync(useImportCookies, { name: 'work', text: TYPED }),
  },
  {
    name: 'the address a plan sign-in came back to (useCompleteSignIn)',
    run: viaMutateAsync(useCompleteSignIn, {
      state: 'state-1',
      redirectUrl: `http://localhost:1455/auth/callback?code=${TYPED}`,
    }),
  },
];

/** What a failed axios call looks like: the answer, and the request it carried (`config.data`), which holds the secret. */
const refusal = () =>
  Object.assign(new Error('Request failed with status code 422'), {
    response: { status: 422, data: { message: 'The service said no.' } },
    config: { data: JSON.stringify({ secret: TYPED }) },
    request: { body: TYPED },
  });

const cacheText = (client: QueryClient) =>
  JSON.stringify(
    client
      .getMutationCache()
      .getAll()
      .map((m) => [m.options.mutationKey, m.state]),
  );

beforeEach(() => {
  for (const fn of Object.values(mockRequest)) {
    fn.mockReset();
    fn.mockResolvedValue({ ok: true, revision: 'rev-2' });
  }
});

describe.each(PATHS)('$name', ({ run }) => {
  it('is in the body of its request and in no mutation of the query client once the service has answered', async () => {
    const client = new QueryClient();
    await run(client);
    const sentBodies = JSON.stringify([mockRequest.put.mock.calls, mockRequest.post.mock.calls]);
    // The call was made, so an empty cache is not an unmade call.
    expect(sentBodies).toContain(TYPED);
    expect(cacheText(client)).not.toContain(TYPED);
  });

  it('is in no mutation and in no error either when the service refuses it', async () => {
    const client = new QueryClient();
    mockRequest.put.mockRejectedValue(refusal());
    mockRequest.post.mockRejectedValue(refusal());
    const { error } = await run(client);
    expect(JSON.stringify([mockRequest.put.mock.calls, mockRequest.post.mock.calls])).toContain(
      TYPED,
    );
    expect(cacheText(client)).not.toContain(TYPED);
    expect(inspect(error, { depth: 8 })).not.toContain(TYPED);
    // What the page words an error from is still there: the status and the service's sentence.
    expect(errorStatus(error)).toBe(422);
  });
});
