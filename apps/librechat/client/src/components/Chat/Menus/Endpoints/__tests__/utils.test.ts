import type { useLocalize } from '~/hooks';
import type { Endpoint } from '~/common';
import { filterItems, getDisplayValue } from '../utils';

const agentsEndpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: true,
  icon: null,
  searchAliases: ['agent marketplace', 'marketplace'],
};

const disabledAgentsEndpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: false,
  icon: null,
};

describe('model selector utilities', () => {
  it('matches endpoint search aliases', () => {
    const results = filterItems([agentsEndpoint], 'marketplace', undefined, undefined);
    expect(results).toEqual([agentsEndpoint]);
  });

  it('does not match agents when there are no selectable agent options', () => {
    const results = filterItems([disabledAgentsEndpoint], 'my agents', undefined, undefined);
    expect(results).toEqual([]);
  });
});

describe('getDisplayValue for a conversation a schedule started (LOR-729)', () => {
  const localize = ((key: string) => key) as ReturnType<typeof useLocalize>;
  const selected = { endpoint: 'agents', model: 'agent_chat', modelSpec: '' };
  const specs = [
    { name: 'chat', label: 'Vera', preset: { endpoint: 'agents', agent_id: 'agent_chat' } },
  ] as never;

  it('names the voice it ran on when the picker has no agents endpoint', () => {
    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [],
        selectedValues: selected,
        modelSpecs: specs,
      }),
    ).toBe('Vera');
  });

  it('falls back to the agent’s own name, then to the prompt to pick a model', () => {
    const agentsMap = { agent_chat: { name: 'Vera agent' } } as never;
    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [],
        selectedValues: selected,
        modelSpecs: [],
        agentsMap,
      }),
    ).toBe('Vera agent');
    expect(
      getDisplayValue({ localize, mappedEndpoints: [], selectedValues: selected, modelSpecs: [] }),
    ).toBe('com_ui_select_model');
  });
});
