import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { TStartupConfig } from 'librechat-data-provider';
import type { SettingsState } from '../types';
import type { VeraData } from '~/data-provider';
import { useFaceConfig } from '~/components/Face/useFace';
import useVeraFace from '~/components/MyAgents/useVeraFace';
import { useSaveChange } from '../useTenantSettings';
import { VERA_KEY } from '~/data-provider/Vera';

const mockPost = jest.fn();
const mockReadConfig = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: jest.fn(() => new Promise(() => undefined)),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const mockKey = [QueryKeys.startupConfig, true, 'default'];
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('@tanstack/react-query').useQuery(mockKey, () => mockReadConfig(), {
      refetchOnMount: false,
    }),
}));

const STATE_KEY = ['tenant-settings', 'state'];

/** As the head serves it to a person who chose a colour for their first agent. */
const face = {
  style: 'flat',
  own: { color: 'plum' },
  looks: { vera: { character: 'nora', color: 'plum' }, clienti: { character: 'fox' } },
};

const config = {
  voices: [
    { id: 'vera', softDefault: true, avatar: { kind: 'character', character: 'nora' } },
    { id: 'clienti', avatar: { kind: 'character', character: 'fox' } },
  ],
};

const veraData = { look: { own: { color: 'plum' }, starting: { character: 'nora' } } };

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockReadConfig.mockResolvedValue({ face });
  await client.fetchQuery(mockKey, mockReadConfig);
  client.setQueryData(STATE_KEY, { revision: 'r1', config });
  client.setQueryData(VERA_KEY, veraData);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </RecoilRoot>
  );
  /* What a chat draws, what "My agents" draws, and the save, as three parts of the page. */
  const chat = renderHook(() => useFaceConfig(), { wrapper });
  const agents = renderHook(
    () => useVeraFace(useQuery<VeraData>(VERA_KEY, { enabled: false }).data),
    { wrapper },
  );
  const save = renderHook(() => useSaveChange(), { wrapper });

  const head = Promise.withResolvers<unknown>();
  mockPost.mockReturnValue(head.promise);
  /* Wrapped, so that awaiting `press` never waits for the head's answer. */
  const press = (ops: Array<{ op: 'set'; path: Array<string | number>; value: unknown }>) => {
    let sent!: Promise<unknown>;
    act(() => {
      sent = save.result.current.mutateAsync({ ops }).catch(() => undefined);
    });
    return { sent };
  };
  const answer = async ({ sent }: { sent: Promise<unknown> }, how: 'accept' | 'refuse') => {
    await act(async () => {
      if (how === 'accept') {
        /* `render`: the head is not asked again until a job ends, so what the page shows is what it holds itself. */
        head.resolve({ unchanged: false, revision: 'r2', restart: 'render' });
      } else {
        head.reject({ response: { status: 422 } });
      }
      await sent;
    });
  };
  return { client, chat, agents, press, answer };
}

const newFaces = [
  {
    op: 'set' as const,
    path: ['voices', 0, 'avatar'],
    value: { kind: 'character', character: 'livia' },
  },
  { op: 'set' as const, path: ['voices', 1, 'avatar'], value: { kind: 'glyph' } },
  { op: 'set' as const, path: ['brand', 'faceStyle'], value: 'ink' },
];

const drawn = {
  style: 'ink',
  own: { color: 'plum' },
  looks: { vera: { character: 'livia', color: 'plum' }, clienti: undefined },
};

beforeEach(() => jest.clearAllMocks());

describe('a face saved in Settings', () => {
  it('is drawn from the press, over an old config read meanwhile, and stays once accepted', async () => {
    const { client, chat, agents, press, answer } = await setup();
    const sent = press(newFaces);
    await waitFor(() => expect(chat.result.current).toEqual(drawn));
    expect(agents.result.current.look).toMatchObject({ character: 'livia', color: 'plum' });

    await act(async () => {
      await client.refetchQueries(mockKey);
    });
    expect(chat.result.current).toEqual(drawn);

    await answer(sent, 'accept');
    await waitFor(() => expect(client.getQueryData<TStartupConfig>(mockKey)?.face).toEqual(drawn));
    expect(chat.result.current).toEqual(drawn);
    expect(agents.result.current.look).toMatchObject({ character: 'livia', color: 'plum' });
    expect(client.getQueryData<SettingsState>(STATE_KEY)?.config.voices[1].avatar).toEqual({
      kind: 'glyph',
    });
  });

  it('gives way to the old one when the save is refused', async () => {
    const { chat, agents, press, answer } = await setup();
    const sent = press(newFaces);
    await waitFor(() => expect(chat.result.current).toEqual(drawn));

    await answer(sent, 'refuse');
    await waitFor(() => expect(chat.result.current).toEqual(face));
    expect(agents.result.current.look).toMatchObject({ character: 'nora', color: 'plum' });
  });
});
