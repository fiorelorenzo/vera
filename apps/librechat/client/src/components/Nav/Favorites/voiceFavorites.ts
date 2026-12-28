import type { TStartupConfig } from 'librechat-data-provider';
import type { Favorite } from '~/store/favorites';

/**
 * TENANT-ONLY. Whether the spec `name` is an agent the person made for themselves (`own-<record id>`, `tenantAccess.js`): theirs
 * to start whatever the voice picker switch says.
 */
export const isOwnVoice = (name: string | null | undefined): boolean =>
  /^own-[0-9a-f]{24}$/.test(name ?? '');

/**
 * TENANT-ONLY. With the voice picker off (`startupConfig.voicePicker === false`) a favourite that points to a voice other
 * than the person's start voice (the spec `/api/config` marks `default`) or an agent of their own is not drawn: opening it would
 * start a new chat on that voice, which the head refuses. A favourite is a voice when its `spec` names one of the config's specs,
 * or its `agentId` is one of their agents. This only decides what is drawn: the stored favourites and their positions are never
 * touched, so turning the picker back on restores them.
 */
export function hidesFavorite(
  startupConfig: Pick<TStartupConfig, 'voicePicker' | 'modelSpecs'> | undefined,
  favorite: Pick<Favorite, 'spec' | 'agentId'>,
): boolean {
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
