import type { TStartupConfig } from 'librechat-data-provider';
import { hidesFavorite } from '../voiceFavorites';

const config = (voicePicker?: boolean) =>
  ({
    voicePicker,
    modelSpecs: {
      list: [
        { name: 'vera', default: true, preset: { endpoint: 'agents', agent_id: 'agent_vera' } },
        { name: 'support', preset: { endpoint: 'agents', agent_id: 'agent_support' } },
      ],
    },
  }) as unknown as TStartupConfig;

describe('favourites of other voices with the voice picker off', () => {
  it('hides a favourite that names another voice by spec or by agent, and keeps the start voice', () => {
    const off = config(false);
    expect(hidesFavorite(off, { spec: 'support' })).toBe(true);
    expect(hidesFavorite(off, { agentId: 'agent_support' })).toBe(true);
    expect(hidesFavorite(off, { spec: 'vera' })).toBe(false);
    expect(hidesFavorite(off, { agentId: 'agent_vera' })).toBe(false);
  });

  it('keeps a favourite of an agent of the person’s own', () => {
    const own = `own-${'a'.repeat(24)}`;
    const off = config(false);
    off.modelSpecs?.list.push({
      name: own,
      preset: { endpoint: 'agents', agent_id: `agent_own_${'a'.repeat(24)}` },
    } as never);
    expect(hidesFavorite(off, { spec: own })).toBe(false);
    expect(hidesFavorite(off, { agentId: `agent_own_${'a'.repeat(24)}` })).toBe(false);
  });

  it('leaves a favourite that is no voice alone', () => {
    expect(hidesFavorite(config(false), { agentId: 'agent_her_own' })).toBe(false);
    expect(hidesFavorite(config(false), {})).toBe(false);
  });

  it('hides nothing with the picker on, or on a head that predates the switch: the pins come back', () => {
    expect(hidesFavorite(config(true), { spec: 'support' })).toBe(false);
    expect(hidesFavorite(config(undefined), { agentId: 'agent_support' })).toBe(false);
    expect(hidesFavorite(undefined, { spec: 'support' })).toBe(false);
  });
});
