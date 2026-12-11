import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { listPollInterval } from './linked/ops';
import type { Account, LinkedAnswer } from './linked/ops';

/**
 * The linked accounts' one read (LOR-782, LOR-937): the caller's own WhatsApp and Telegram accounts, and for an administrator everyone's, each as the server answers right now, with what the caller may add and the state of the installation's Telegram application. The list is read when the
 * area opens and when the window is focused again, and every five seconds while a service is being started with a key just saved.
 */
export const LINKED_KEY = ['tenant-settings', 'linked-accounts'] as const;

export const linkedUrl = (path = '') =>
  `${apiBaseUrl()}/api/tenant/settings/linked-accounts${path}`;

export const useLinkedAccounts = (enabled = true) =>
  useQuery<LinkedAnswer>(LINKED_KEY, () => request.get(linkedUrl()), {
    enabled,
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (data) => listPollInterval(data),
  });

/** Adds the caller's own account of a kind: the service names its server and starts the job that runs it. */
export const addAccount = (
  kind: 'whatsapp' | 'telegram',
): Promise<{
  account: Pick<Account, 'kind' | 'server' | 'owner' | 'mine' | 'state' | 'as'>;
  job: { id: string } | null;
}> => request.post(linkedUrl('/accounts'), { kind });

/** Removes the caller's own account: the service signs it out and deletes its session before it takes the server away. */
export const removeAccount = (
  server: string,
): Promise<{ removed: boolean; job: { id: string } | null }> =>
  request.delete(linkedUrl(`/accounts/${encodeURIComponent(server)}`));
