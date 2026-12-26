import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { Machine } from '~/components/Connections/machines/model';

/** A machine with the person it belongs to; `owner` is null for a person the head no longer has. */
export type OwnedMachine = Machine & {
  owner: { email: string; name: string | null; avatar: string | null } | null;
};

/**
 * Everyone's machines, for whoever holds `users.manage` (`GET /api/tenant/machines`, `docs/develop/head/machines.md`, "Machines: everyone's, for the administrators"). Anyone else is refused, and
 * the Machines area is then not listed at all, as Backup is not for a person who cannot read it. Read only: the row's actions are its person's.
 */
export const useAllMachines = (enabled: boolean) =>
  useQuery<{ machines: OwnedMachine[] }>(
    ['tenant-machines', 'all'],
    () => request.get(`${apiBaseUrl()}/api/tenant/machines`),
    { enabled, staleTime: 15_000, retry: false, refetchInterval: 60_000 },
  );
