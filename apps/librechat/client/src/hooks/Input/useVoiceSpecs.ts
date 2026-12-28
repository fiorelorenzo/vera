import { useMemo } from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TAgentsMap, TModelSpec } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useAgentsMapContext } from '~/Providers';
import { ownFirst } from '~/utils/ownAgents';

/**
 * The installation's voices as the picker lists them: the model specs of the startup config, cut down to the agents the person may
 * reach (`agentsMap` is already permission-filtered). A spec that is not an agent stays. The person's own agents come right after
 * the first one. The header's picker and the regenerate menu read the one list, so they cannot disagree about which voices exist.
 */
export function voiceSpecsOf(
  specs: TModelSpec[] | undefined,
  agentsMap: TAgentsMap | undefined,
): TModelSpec[] {
  const list = ownFirst(specs ?? []);
  if (!agentsMap) {
    return list;
  }
  return list.filter((spec) => {
    if (spec.preset?.endpoint === EModelEndpoint.agents && spec.preset?.agent_id) {
      return spec.preset.agent_id in agentsMap;
    }
    return true;
  });
}

/** The voices the person may pick from, from the same list as the picker. */
export default function useVoiceSpecs(): TModelSpec[] {
  const { data: startupConfig } = useGetStartupConfig();
  const agentsMap = useAgentsMapContext();
  const specs = startupConfig?.modelSpecs?.list;
  return useMemo(() => voiceSpecsOf(specs, agentsMap), [specs, agentsMap]);
}
