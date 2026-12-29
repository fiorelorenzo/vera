import { useCallback } from 'react';
import { getDefaultStore } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { personAtom } from '~/utils/person';

/**
 * TENANT-ONLY. What the head serves from the tenant's state and the client keeps until it is told otherwise: the startup
 * config (the picker's `modelChoices`, the voices, the sections, what Settings may show), the endpoints and their models, and the
 * agents (a voice's model and tools, rewritten by the agent sync). The startup config is cached with no expiry, so a change made in
 * Settings never reached an open chat: an account added and given to the person stayed out of the model picker, and the chip drew
 * the model with no mark, until a reload (2026-11-24).
 */
const HEAD_KEYS = [
  [QueryKeys.startupConfig],
  [QueryKeys.endpoints],
  [QueryKeys.models],
  [QueryKeys.agent],
  [QueryKeys.agents],
] as const;

/**
 * Fetches everything the head derives from the tenant's state again now, including what no mounted component is watching: the startup
 * config is read with `refetchOnMount: false`, so a query only marked stale while the person is on the Settings page would still be the
 * old one when the chat mounts again.
 */
export const refreshHead = (client: QueryClient) =>
  Promise.all(
    /* Somebody only in a team has no models or agents to list, and a refetch would ask even where a query is off. */
    (getDefaultStore().get(personAtom) ? HEAD_KEYS.slice(0, 2) : HEAD_KEYS).map((key) =>
      client.invalidateQueries([...key], { refetchType: 'all' }),
    ),
  );

/** `refreshHead` bound to the page's query client: called after a change of an account or a grant, and when a Settings job ends. */
export function useRefreshHead() {
  const client = useQueryClient();
  return useCallback(() => refreshHead(client), [client]);
}
