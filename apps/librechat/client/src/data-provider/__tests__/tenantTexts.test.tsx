import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Agent, AgentListResponse, TModelSpec, TStartupConfig } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useGetStartupConfig,
  useGetSharedStartupConfig,
  sharedStartupConfigKey,
  startupConfigKey,
} from '../Endpoints';
import { useGetAgentByIdQuery, useListAgentsQuery } from '../Agents';
import store from '~/store';

/** A deployment that gives its welcome, footer and two voices in Italian (the default) and English. */
const tenantTexts = {
  default: 'it',
  welcome: { it: 'Ciao', en: 'Hi' },
  footer: { it: 'Vera, assistente', en: 'Vera, assistant' },
  voices: {
    chat: {
      label: { it: 'Vera', en: 'Vera, in English' },
      description: { it: 'Agenda', en: 'Calendar' },
    },
    seaview: {
      label: { it: 'Seaview', en: 'Seaview (work)' },
      description: { it: 'Lavoro', en: 'Work' },
    },
  },
};

const spec = (name: string, label: string, description: string, agent_id: string) =>
  ({ name, label, description, preset: { endpoint: 'agents', agent_id } }) as unknown as TModelSpec;

const servedConfig = (withTexts: boolean): TStartupConfig =>
  ({
    appTitle: 'Vera',
    interface: { customWelcome: 'Ciao' },
    customFooter: 'Vera, assistente',
    modelSpecs: {
      list: [
        spec('chat', 'Vera', 'Agenda', 'agent_chat'),
        spec('seaview', 'Seaview', 'Lavoro', 'agent_seaview'),
      ],
    },
    ...(withTexts ? { tenantTexts } : {}),
  }) as unknown as TStartupConfig;

const agents: Agent[] = [
  { id: 'agent_chat', name: 'Vera', description: 'Agenda', instructions: 'You are Vera.' },
  {
    id: 'agent_seaview',
    name: 'Seaview',
    description: 'Lavoro',
    instructions: 'You are the Seaview voice.',
  },
  { id: 'agent_mine', name: 'Mine', description: 'Mine only', instructions: 'x' },
] as Agent[];

const LIST_PARAMS = { requiredPermission: 1 };

function setup({ lang, withTexts = true }: { lang: string; withTexts?: boolean }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, cacheTime: Infinity } },
  });
  const served = servedConfig(withTexts);
  queryClient.setQueryData(startupConfigKey(true), served);
  queryClient.setQueryData([QueryKeys.endpoints], { agents: { type: 'agents' } });
  const list: AgentListResponse = {
    object: 'list',
    data: agents,
    first_id: '',
    last_id: '',
    has_more: false,
  };
  queryClient.setQueryData([QueryKeys.agents, LIST_PARAMS], list);
  queryClient.setQueryData([QueryKeys.agent, 'agent_chat'], agents[0]);
  queryClient.setQueryData(sharedStartupConfigKey('abc'), {
    appTitle: 'Vera',
    customFooter: 'Vera, assistente',
    ...(withTexts ? { tenantTexts: { default: 'it', footer: tenantTexts.footer } } : {}),
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, true);
          set(store.user, { id: 'u1' } as never);
          set(store.lang, lang);
        }}
      >
        {children}
      </RecoilRoot>
    </QueryClientProvider>
  );
  return { wrapper, served };
}

/** The language switch of the settings: the same atom the picker's menu writes. */
function useLanguage() {
  const { useRecoilState } = jest.requireActual('recoil') as typeof import('recoil');
  return useRecoilState(store.lang);
}

describe('the head in the reader language (tenantTexts)', () => {
  /** The language atom persists itself, and a stored choice outranks the state a test starts from. */
  beforeEach(() => localStorage.clear());

  it('shows an English reader the English welcome, footer and picker', () => {
    const { wrapper } = setup({ lang: 'en' });
    const { result } = renderHook(() => useGetStartupConfig(), { wrapper });

    expect(result.current.data?.interface?.customWelcome).toBe('Hi');
    expect(result.current.data?.customFooter).toBe('Vera, assistant');
    expect(result.current.data?.modelSpecs?.list.map((s) => [s.label, s.description])).toEqual([
      ['Vera, in English', 'Calendar'],
      ['Seaview (work)', 'Work'],
    ]);
  });

  it('shows an Italian reader, and one whose language the tenant lacks, the default text unchanged', () => {
    for (const lang of ['it', 'it-IT', 'de']) {
      const { wrapper, served } = setup({ lang });
      const { result } = renderHook(() => useGetStartupConfig(), { wrapper });
      expect(result.current.data).toBe(served);
    }
  });

  it('follows a change of language without a second fetch', () => {
    const { wrapper } = setup({ lang: 'it' });
    const { result } = renderHook(
      () => ({ config: useGetStartupConfig(), language: useLanguage() }),
      { wrapper },
    );
    expect(result.current.config.data?.customFooter).toBe('Vera, assistente');

    act(() => result.current.language[1]('en'));
    expect(result.current.config.data?.customFooter).toBe('Vera, assistant');

    act(() => result.current.language[1]('it'));
    expect(result.current.config.data?.customFooter).toBe('Vera, assistente');
  });

  it('names the agents of the voices in the language of the picker and leaves the others alone', () => {
    const { wrapper } = setup({ lang: 'en' });
    const { result } = renderHook(
      () => ({
        config: useGetStartupConfig(),
        list: useListAgentsQuery(LIST_PARAMS),
        one: useGetAgentByIdQuery('agent_chat'),
      }),
      { wrapper },
    );

    const names = result.current.list.data?.data.map((agent) => [agent.name, agent.description]);
    expect(names).toEqual([
      ['Vera, in English', 'Calendar'],
      ['Seaview (work)', 'Work'],
      ['Mine', 'Mine only'],
    ]);
    expect(result.current.list.data?.data.map((agent) => agent.name).slice(0, 2)).toEqual(
      result.current.config.data?.modelSpecs?.list.map((s) => s.label),
    );
    expect(result.current.one.data?.name).toBe('Vera, in English');
    // What the model is told is the record's own, never the reader's.
    expect(result.current.list.data?.data.map((agent) => agent.instructions)).toEqual(
      agents.map((agent) => agent.instructions),
    );
  });

  it('reads the record as stored for a caller that edits it, so a save never writes a translation back', () => {
    const { wrapper } = setup({ lang: 'en' });
    const { result } = renderHook(
      () => ({
        shown: useGetAgentByIdQuery('agent_chat'),
        edited: useGetAgentByIdQuery('agent_chat', undefined, { localize: false }),
      }),
      { wrapper },
    );
    expect(result.current.shown.data?.name).toBe('Vera, in English');
    expect(result.current.edited.data?.name).toBe('Vera');
    expect(result.current.edited.data).toBe(agents[0]);
  });

  it('keeps what the head serves for a reader of the default language, even when it changed after the render', () => {
    const { wrapper } = setup({ lang: 'it' });
    const { result } = renderHook(() => useListAgentsQuery(LIST_PARAMS), { wrapper });
    expect(result.current.data?.data).toBe(agents);
  });

  it('gives a caller its own select the localized agents', () => {
    const { wrapper } = setup({ lang: 'en' });
    const { result } = renderHook(
      () =>
        useListAgentsQuery(LIST_PARAMS, { select: (res) => res.data.map((agent) => agent.name) }),
      { wrapper },
    );
    expect(result.current.data).toEqual(['Vera, in English', 'Seaview (work)', 'Mine']);
  });

  it('answers a shared link footer in the reader language', () => {
    const { wrapper } = setup({ lang: 'en' });
    const { result } = renderHook(() => useGetSharedStartupConfig('abc'), { wrapper });
    expect(result.current.data?.customFooter).toBe('Vera, assistant');
  });

  it('is the same data, object for object, for a deployment that gives one language', () => {
    const { wrapper, served } = setup({ lang: 'en', withTexts: false });
    const { result } = renderHook(
      () => ({
        config: useGetStartupConfig(),
        list: useListAgentsQuery(LIST_PARAMS),
        shared: useGetSharedStartupConfig('abc'),
      }),
      { wrapper },
    );
    expect(result.current.config.data).toBe(served);
    expect(result.current.list.data?.data).toBe(agents);
    expect(result.current.shared.data?.customFooter).toBe('Vera, assistente');
  });
});
