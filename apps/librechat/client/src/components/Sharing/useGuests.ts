import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { MailState } from '~/components/TenantSettings/people/MailNote';

/** What a guest can be shared (`api/server/services/tenantGuests.js`). */
export type GuestScope = 'chats' | 'artifacts';

/** A guest of the signed-in person, as the share dialogs show it. */
export type Guest = {
  id: string;
  email: string;
  name: string;
  scope: GuestScope[];
  /** ISO time the guest stops working. */
  expiresAt: string;
};

export type GuestLimits = { days: number; maxDays: number; perPerson: number };
export type GuestList = { guests: Guest[]; limits: GuestLimits };
export type GuestInvited = {
  guest: Guest;
  /** The single-use link that sets the guest's password, shown once; null for a guest the person already had. */
  link: string | null;
  existing: boolean;
  /** Where mail is configured: what became of mailing the link. */
  mail?: MailState;
};

export const GUESTS_QUERY_KEY = ['tenant-guests'] as const;
const url = (path = '') => `${apiBaseUrl()}/api/tenant/guests${path}`;

/** The code a refused call answers (`has_account`, `limit`, `bad_days`...), or `failed`. */
export function guestErrorCode(error: unknown): string {
  const data = (error as { response?: { data?: { code?: string } } } | null)?.response?.data;
  return typeof data?.code === 'string' ? data.code : 'failed';
}

/** The signed-in person's own active guests and the installation's limits. Only asked while a dialog that offers guests is open. */
export function useGuests(enabled: boolean) {
  return useQuery<GuestList>(GUESTS_QUERY_KEY, () => request.get(url()), {
    enabled,
    staleTime: 0,
    retry: false,
  });
}

/** Ends one of the person's own guests now (its sessions and grants go with it) and refreshes the list. */
export function useEndGuest() {
  const client = useQueryClient();
  return useMutation<{ ok: boolean }, unknown, string>((id) => request.delete(url(`/${id}`)), {
    onSuccess: () => client.invalidateQueries(GUESTS_QUERY_KEY),
  });
}

/** Invites a guest (or adds to what one's own guest was shared) and refreshes the list. */
export function useInviteGuest() {
  const client = useQueryClient();
  return useMutation<GuestInvited, unknown, { email: string; days: number; scope: GuestScope[] }>(
    (body) => request.post(url(), body),
    { onSuccess: () => client.invalidateQueries(GUESTS_QUERY_KEY) },
  );
}
