import useIsPerson from '~/utils/person';
import { useMemo } from 'react';
import { PermissionBits } from 'librechat-data-provider';
import type { TAgentsMap, AgentListResponse } from 'librechat-data-provider';
import { useCatalogReady } from '~/hooks/useCatalogWarmup';
import { useGetStartupConfig, useListAgentsQuery } from '~/data-provider';
import { mapAgents } from '~/utils';

const selectAgents = (res: AgentListResponse) => mapAgents(res.data);

/**
 * TENANT-ONLY: the one agent of somebody only in a team, which no list holds and no document stands behind: the head compiles
 * it for each turn (`services/ownAgents.js`, `OUTSIDER_AGENT_ID`). Its provider, which says what may be attached, is that of a
 * vendor they hold a key of.
 */
const personAgents = (provider: string): TAgentsMap =>
  ({
    agent_outsider: { id: 'agent_outsider', name: 'Vera', provider, model_parameters: {} },
  }) as unknown as TAgentsMap;

export default function useAgentsMap({
  isAuthenticated,
  enabled,
}: {
  isAuthenticated: boolean;
  enabled?: boolean;
}): TAgentsMap | undefined {
  const ready = useCatalogReady('agents');
  const person = useIsPerson();
  const provider = useGetStartupConfig().data?.modelChoices?.[0]?.models[0]?.endpoint ?? '';
  const theirs = useMemo(() => (person ? personAgents(provider) : undefined), [person, provider]);
  const { data: mappedAgents = null } = useListAgentsQuery(
    { requiredPermission: PermissionBits.VIEW },
    {
      select: selectAgents,
      /* TENANT-ONLY: the map names what is already in use, so it holds the agents offered nowhere too. */
      includeNotOffered: true,
      enabled: isAuthenticated && (enabled ?? ready),
    },
  );

  const agentsMap = useMemo<TAgentsMap | undefined>(() => {
    return mappedAgents !== null ? mappedAgents : undefined;
  }, [mappedAgents]);

  return theirs ?? agentsMap;
}
