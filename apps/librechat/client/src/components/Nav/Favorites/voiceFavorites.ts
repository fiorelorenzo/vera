import type { TStartupConfig, TAgentsMap } from 'librechat-data-provider';
import type { Favorite } from '~/store/favorites';
import { isOwnVoice } from '~/utils/ownAgents';

/**
 * TENANT-ONLY. With the voice picker off (`startupConfig.voicePicker === false`) a favourite that points to a voice other
 * than the person's start voice (the spec `/api/config` marks `default`) or an agent of their own is not drawn: opening it would
 * start a new chat on that voice, which the head refuses. A favourite is a voice when its `spec` names one of the config's specs,
 * or its `agentId` is one of their agents. This only decides what is drawn: the stored favourites and their positions are never
 * touched, so turning the picker back on restores them.
 *
 * Nor is a favourite of an agent the head marks `notOffered` (one of the old builder, with one builder), picker on or off.
 */
export function hidesFavorite(
  startupConfig: Pick<TStartupConfig, 'voicePicker' | 'modelSpecs'> | undefined,
  favorite: Pick<Favorite, 'spec' | 'agentId'>,
  agentsMap?: TAgentsMap,
): boolean {
  if (favorite.agentId && agentsMap?.[favorite.agentId]?.notOffered) {
    return true;
  }
  if (startupConfig?.voicePicker !== false) {
    return false;
  }
  const specs = startupConfig.modelSpecs?.list ?? [];
  const start = specs.find((spec) => spec.default === true);
  const spec = favorite.spec
    ? specs.find((candidate) => candidate.name === favorite.spec)
    : undefined;
  const byAgent = favorite.agentId
    ? specs.find((candidate) => candidate.preset?.agent_id === favorite.agentId)
    : undefined;
  const voice = spec ?? byAgent;
  return voice !== undefined && voice !== start && !isOwnVoice(voice.name);
}
