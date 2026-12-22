import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type {
  ActivityEntry,
  HookId,
  HookSettings,
  MachineCall,
  MachinesAnswer,
  PairRequest,
  Receives,
  ServiceId,
  Ticket,
} from './model';

/**
 * The calls of the Machines tab (`routes/machines.js`, behind the session and the `connections` section). Whose machines these are is the
 * session's, never a parameter. Every answer is `no-store`; the lists keep themselves fresh only where a person is waiting on one.
 */
const url = (path = '') => `${apiBaseUrl()}/api/machines${path}`;

export const MACHINES_KEY = ['machines'] as const;
const REQUESTS_KEY = ['machines', 'requests'] as const;

/** How often the wizard asks for a request, and for the machine's first report, while it waits. */
export const POLL_MS = 2000;
/** How long the wizard waits for a machine's first report before it says the machine will show its agents later. */
export const FIRST_REPORT_MS = 60_000;
/** How often the open tab re-reads the list, so a row's state follows the machine. */
export const LIST_REFRESH_MS = 30_000;

/** The person's machines. `refetchMs` keeps the list fresh while the person watches it. */
export function useMachines(enabled: boolean, refetchMs: number | false = false) {
  return useQuery<MachinesAnswer>(MACHINES_KEY, () => request.get(url()), {
    enabled,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    refetchInterval: refetchMs,
  });
}

/** The pairing requests waiting for the person's yes. Read every two seconds for as long as `waiting`. */
export function usePairRequests(waiting: boolean) {
  return useQuery<{ requests: PairRequest[] }>(REQUESTS_KEY, () => request.get(url('/requests')), {
    enabled: waiting,
    retry: false,
    staleTime: 0,
    cacheTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: waiting ? POLL_MS : false,
  });
}

export type TicketRequest = { name: string; receives: Receives };

/** A new ticket forgets the requests read so far: the last ticket's request, under the same name, must not be taken for the new one's. */
export function useMakeTicket() {
  const client = useQueryClient();
  return useMutation<Ticket, unknown, TicketRequest>(
    (body) => request.post(url('/tickets'), body),
    { onSuccess: () => client.resetQueries(REQUESTS_KEY, { exact: true }) },
  );
}

/** Revokes a ticket nobody spent (Back, Cancel): the command it made stops working. A ticket already spent or gone answers 404, which nothing needs to hear. */
export function useRevokeTicket() {
  return useMutation<unknown, unknown, string>((ticketId) =>
    request.delete(url(`/tickets/${ticketId}`)),
  );
}

/** What a machine wrote to the person's library, newest first. Read only while `enabled` (the row is open). */
export function useMachineActivity(id: string, enabled: boolean) {
  return useQuery<{ entries: ActivityEntry[] }>(
    [...MACHINES_KEY, 'activity', id],
    () => request.get(url(`/${id}/activity`)),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );
}

/** The connector calls Vera relayed for a machine, newest first. Read only while `enabled` (the row is open). */
export function useMachineCalls(id: string, enabled: boolean) {
  return useQuery<{ calls: MachineCall[] }>(
    [...MACHINES_KEY, 'calls', id],
    () => request.get(url(`/${id}/calls`)),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );
}

/** Ends the machine's key at once; the machine collects a new one at its next sync. */
export function useRotateKey() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, string>((id) => request.post(url(`/${id}/rotate`), {}), {
    onSuccess: () => client.invalidateQueries(MACHINES_KEY, { exact: true }),
  });
}

/** The person's answer to a request: the machine that shows this code may have a key, or may not (the ticket is burned). */
export function useDecide() {
  return useMutation<
    { id: string; state: string },
    unknown,
    { id: string; decision: 'approve' | 'refuse' }
  >(({ id, decision }) => request.post(url(`/requests/${id}/${decision}`), {}));
}

export function useRenameMachine() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, { id: string; name: string }>(
    ({ id, name }) => request.patch(url(`/${id}`), { name }),
    { onSuccess: () => client.invalidateQueries(MACHINES_KEY, { exact: true }) },
  );
}

/** Switches services of a machine's profile; saved at once, and Vera holds the machine to it from its next call. */
export function useSetMachineServices() {
  const client = useQueryClient();
  return useMutation<
    unknown,
    unknown,
    { id: string; services: Partial<Record<ServiceId, boolean>> }
  >(({ id, services }) => request.patch(url(`/${id}/services`), { services }), {
    onSuccess: () => client.invalidateQueries(MACHINES_KEY, { exact: true }),
  });
}

/** Switches one or more of a machine's hooks; saved at once. The machine applies it at its next sync. */
export function useSetMachineHooks() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, { id: string; hooks: Partial<Record<HookId, boolean>> }>(
    ({ id, hooks }) => request.patch(url(`/${id}/hooks`), { hooks }),
    { onSuccess: () => client.invalidateQueries(MACHINES_KEY, { exact: true }) },
  );
}

const HOOK_SETTINGS_KEY = [...MACHINES_KEY, 'hook-settings'] as const;

/** What the product's hooks are configured with, kept in Vera once for all of the person's machines. Read only while the block is shown. */
export function useHookSettings(enabled: boolean) {
  return useQuery<HookSettings>(HOOK_SETTINGS_KEY, () => request.get(url('/hook-settings')), {
    enabled,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
}

/** Stores the whole of the settings; each machine takes them at its next sync. */
export function useSetHookSettings() {
  const client = useQueryClient();
  return useMutation<HookSettings, unknown, Pick<HookSettings, 'gmail'>>(
    (body) => request.put(url('/hook-settings'), body),
    { onSuccess: (saved) => client.setQueryData(HOOK_SETTINGS_KEY, saved) },
  );
}

/**
 * Disconnects an active machine, which refuses its key at once and leaves the row as "Disconnected" until the machine reports its files
 * cleaned; on a machine already disconnected it removes the row.
 */
export function useRemoveMachine() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, string>((id) => request.delete(url(`/${id}`)), {
    onSuccess: () => client.invalidateQueries(MACHINES_KEY, { exact: true }),
  });
}
