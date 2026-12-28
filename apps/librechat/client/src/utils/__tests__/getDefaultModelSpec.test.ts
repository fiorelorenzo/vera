import { Constants, EModelEndpoint, LocalStorageKeys } from 'librechat-data-provider';
import type { TModelSpec, TStartupConfig } from 'librechat-data-provider';
import { agentToKeepOnNewChat, getDefaultModelSpec } from '../endpoints';
import { ownFirst } from '../ownAgents';

const createModelSpec = (name: string, overrides: Partial<TModelSpec> = {}): TModelSpec =>
  ({
    name,
    label: name,
    preset: {
      endpoint: EModelEndpoint.openAI,
      model: name,
    },
    ...overrides,
  }) as TModelSpec;

const createStartupConfig = (
  list: TModelSpec[],
  {
    prioritize = true,
    modelSelect = true,
    addedEndpoints,
  }: { prioritize?: boolean; modelSelect?: boolean; addedEndpoints?: string[] } = {},
): TStartupConfig =>
  ({
    interface: {
      modelSelect,
    },
    modelSpecs: {
      prioritize,
      list,
      ...(addedEndpoints ? { addedEndpoints } : {}),
    },
  }) as TStartupConfig;

const writeLastModel = (endpoint: string, model: string) => {
  const stored = JSON.parse(localStorage.getItem(LocalStorageKeys.LAST_MODEL) ?? '{}') as Record<
    string,
    string
  >;
  stored[endpoint] = model;
  localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify(stored));
};

/** Mirrors what the conversation effect persists after a spec preset is applied */
const persistAppliedSpec = (spec: TModelSpec, conversationId: string = Constants.NEW_CONVO) => {
  localStorage.setItem(LocalStorageKeys.LAST_SPEC, spec.name);
  writeLastModel(spec.preset.endpoint as string, spec.preset.model as string);
  localStorage.setItem(
    `${LocalStorageKeys.LAST_CONVO_SETUP}_0`,
    JSON.stringify({
      conversationId,
      endpoint: spec.preset.endpoint,
      model: spec.preset.model,
      spec: spec.name,
    }),
  );
};

/** Mirrors what the conversation effect persists after the user selects an agent */
const persistAgentSelection = (agentId: string) => {
  localStorage.setItem(`${LocalStorageKeys.AGENT_ID_PREFIX}0`, agentId);
  localStorage.setItem(
    `${LocalStorageKeys.LAST_CONVO_SETUP}_0`,
    JSON.stringify({
      endpoint: EModelEndpoint.agents,
      agent_id: agentId,
      model: null,
      spec: null,
    }),
  );
};

/** Mirrors what the conversation effect persists after an ephemeral endpoint → model pick */
const persistEphemeralSelection = (endpoint: string, model: string) => {
  writeLastModel(endpoint, model);
  localStorage.setItem(
    `${LocalStorageKeys.LAST_CONVO_SETUP}_0`,
    JSON.stringify({ endpoint, model, spec: null }),
  );
};

describe('the order of agents and the start of a chat', () => {
  const own = { name: `own-${'a'.repeat(24)}`, label: 'Ledger' } as TModelSpec;
  const vera = { name: 'vera', label: 'Vera', softDefault: true } as TModelSpec;
  const ops = { name: 'ops', label: 'Ops' } as TModelSpec;

  it('puts the person’s own agents right after the first one', () => {
    expect(ownFirst([ops, vera, own]).map((spec) => spec.name)).toEqual(['vera', own.name, 'ops']);
    const without = [ops, vera];
    expect(ownFirst(without)).toBe(without);
  });

  it('never keeps an agent of their own for a new chat', () => {
    const config = { modelSpecs: { addedEndpoints: ['agents'], list: [] } } as never;
    const chat = (agent_id: string) => ({ endpoint: EModelEndpoint.agents, agent_id });
    expect(agentToKeepOnNewChat(config, chat(`agent_own_${'a'.repeat(24)}`))).toBeUndefined();
    expect(agentToKeepOnNewChat(config, chat('agent_other'))).toMatchObject({
      agent_id: 'agent_other',
    });
  });
});

describe('getDefaultModelSpec', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('uses the soft default for a fresh user with no prior selection', () => {
    const regularSpec = createModelSpec('regular-spec');
    const softSpec = createModelSpec('soft-spec', { softDefault: true });

    const result = getDefaultModelSpec(createStartupConfig([regularSpec, softSpec]));

    expect(result).toEqual({ softDefault: softSpec });
  });

  describe('a new chat always starts on the soft default (the chat voice)', () => {
    const softSpec = createModelSpec('soft-spec', { softDefault: true });
    const lastSpec = createModelSpec('last-spec');

    it('over the voice the person used last', () => {
      persistAppliedSpec(lastSpec);

      expect(getDefaultModelSpec(createStartupConfig([softSpec, lastSpec]))).toEqual({
        softDefault: softSpec,
      });
    });

    it('over the voice used last, with the model menu on and specs not prioritized', () => {
      persistAppliedSpec(lastSpec);

      expect(
        getDefaultModelSpec(createStartupConfig([softSpec, lastSpec], { prioritize: false })),
      ).toEqual({ softDefault: softSpec });
    });

    it('over a stored agent pick', () => {
      persistAgentSelection('agent_123');

      expect(getDefaultModelSpec(createStartupConfig([softSpec]))).toEqual({
        softDefault: softSpec,
      });
    });

    it('over a stored endpoint and model pick', () => {
      persistEphemeralSelection(EModelEndpoint.openAI, 'gpt-4o');

      expect(getDefaultModelSpec(createStartupConfig([softSpec]))).toEqual({
        softDefault: softSpec,
      });
    });

    it('again after the soft default itself was the last one used', () => {
      persistAppliedSpec(softSpec);

      expect(getDefaultModelSpec(createStartupConfig([softSpec, lastSpec]))).toEqual({
        softDefault: softSpec,
      });
    });
  });

  it('keeps hard admin defaults ahead of user history and soft defaults', () => {
    const hardSpec = createModelSpec('hard-spec', { default: true });
    const softSpec = createModelSpec('soft-spec', { softDefault: true });
    persistAppliedSpec(softSpec);

    const result = getDefaultModelSpec(createStartupConfig([softSpec, hardSpec]));

    expect(result).toEqual({ default: hardSpec });
  });

  it('carries the last selected spec forward only when no soft default is configured', () => {
    const first = createModelSpec('first-spec');
    const lastSpec = createModelSpec('last-spec');
    persistAppliedSpec(lastSpec);

    expect(getDefaultModelSpec(createStartupConfig([first, lastSpec]))).toEqual({
      last: lastSpec,
    });
  });

  it('preserves the legacy first-spec fallback when no soft default is configured', () => {
    const firstSpec = createModelSpec('first-spec');
    const secondSpec = createModelSpec('second-spec');

    const result = getDefaultModelSpec(createStartupConfig([firstSpec, secondSpec]));

    expect(result).toEqual({ default: firstSpec });
  });

  it('yields to the model menu when specs are not prioritized and nothing is configured as default', () => {
    const firstSpec = createModelSpec('first-spec');

    expect(getDefaultModelSpec(createStartupConfig([firstSpec], { prioritize: false }))).toBe(
      undefined,
    );
  });
});

describe('agentToKeepOnNewChat', () => {
  const agentsOnly = createStartupConfig([createModelSpec('soft-spec', { softDefault: true })], {
    addedEndpoints: [EModelEndpoint.agents],
  });
  const agentChat = {
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent_123',
    spec: null,
  } as const;

  it('keeps the agent a person chose when the allow-list offers only agents', () => {
    expect(agentToKeepOnNewChat(agentsOnly, agentChat)).toEqual({
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_123',
    });
  });

  it('keeps nothing where the selector also offers endpoints: the soft default is where a new chat starts', () => {
    const withEndpoints = createStartupConfig(
      [createModelSpec('soft-spec', { softDefault: true })],
      {
        addedEndpoints: [EModelEndpoint.agents, EModelEndpoint.openAI],
      },
    );

    expect(agentToKeepOnNewChat(withEndpoints, agentChat)).toBeUndefined();
    expect(agentToKeepOnNewChat(createStartupConfig([]), agentChat)).toBeUndefined();
    expect(agentToKeepOnNewChat(undefined, agentChat)).toBeUndefined();
  });

  it('keeps nothing of a chat that holds no concrete agent pick', () => {
    expect(agentToKeepOnNewChat(agentsOnly, null)).toBeUndefined();
    expect(
      agentToKeepOnNewChat(agentsOnly, { endpoint: EModelEndpoint.openAI, agent_id: null }),
    ).toBeUndefined();
    expect(
      agentToKeepOnNewChat(agentsOnly, { endpoint: EModelEndpoint.agents, agent_id: '' }),
    ).toBeUndefined();
    expect(
      agentToKeepOnNewChat(agentsOnly, {
        endpoint: EModelEndpoint.agents,
        agent_id: String(Constants.EPHEMERAL_AGENT_ID),
      }),
    ).toBeUndefined();
  });

  it('never starts a new chat from an agent of the person’s own, even as their last choice', () => {
    const own = createModelSpec(`own-${'d'.repeat(24)}`);
    const shared = createModelSpec('shared');
    persistAppliedSpec(own);

    expect(
      getDefaultModelSpec(createStartupConfig([shared, own], { prioritize: false })),
    ).toBeUndefined();
  });

  it('leaves a chat on a spec to the spec, the soft default included', () => {
    expect(agentToKeepOnNewChat(agentsOnly, { ...agentChat, spec: 'soft-spec' })).toBeUndefined();
  });
});
