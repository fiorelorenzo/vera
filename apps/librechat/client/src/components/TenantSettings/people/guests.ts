import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { MailState } from './MailNote';

/**
 * The guests from outside the installation, as the people administrator sees them (`docs/administer/multi-user.md`, "Guests"): every active one and those that ended or ran
 * out in the last 30 days, extended within the longest a guest lasts and ended now. Both are actions with their own confirmation, not staged changes: they change
 * the head's accounts, not the tenant file, and History is told of each by the head.
 */
export type AdminGuest = {
  id: string;
  email: string;
  inviterEmail: string | null;
  scope: Array<'chats' | 'artifacts'>;
  days: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  endedBy: 'expiry' | 'person' | null;
  status: 'active' | 'expired' | 'ended';
  /** Whole days it may still be given before it reaches the longest a guest lasts, counted from its invitation. */
  extendableDays: number;
  /** Where mail is configured: what became of the last mail to them. */
  mail?: MailState;
};
export type AdminGuestList = {
  guests: AdminGuest[];
  limits: { days: number; maxDays: number; perPerson: number };
};

const url = (path = '') => `${apiBaseUrl()}/api/tenant/guests${path}`;
export const ADMIN_GUESTS_KEY = ['tenant-guests', 'all'];

/** For People and roles (`users.manage`): asked while the area is open, and refreshed by every action. */
export const useAdminGuests = (enabled: boolean) =>
  useQuery<AdminGuestList>(ADMIN_GUESTS_KEY, () => request.get(url('/all')), {
    enabled,
    staleTime: 15_000,
    retry: false,
  });

const refresh = (queryClient: ReturnType<typeof useQueryClient>) => {
  void queryClient.invalidateQueries(ADMIN_GUESTS_KEY);
  // The person who invited it sees their own list in the share dialogs.
  void queryClient.invalidateQueries(['tenant-guests']);
  void queryClient.invalidateQueries(['tenant-history']);
  void queryClient.invalidateQueries(['tenant-audit']);
};

export function useExtendGuest() {
  const queryClient = useQueryClient();
  return useMutation<{ guest: AdminGuest }, unknown, { id: string; days: number }>(
    ({ id, days }) => request.post(url(`/${id}/extend`), { days }),
    { onSettled: () => refresh(queryClient) },
  );
}

export function useEndAdminGuest() {
  const queryClient = useQueryClient();
  return useMutation<{ ok: boolean; failures: string[] }, unknown, string>(
    (id) => request.delete(url(`/${id}`)),
    { onSettled: () => refresh(queryClient) },
  );
}

/** What a failed answer said: its `code`, and the numbers the sentence names. */
export function guestFailure(error: unknown): {
  code: string | undefined;
  maxDays?: number;
  remaining?: number;
} {
  const data = (
    error as {
      response?: { data?: { code?: string; maxDays?: number; remaining?: number } };
    } | null
  )?.response?.data;
  return { code: data?.code, maxDays: data?.maxDays, remaining: data?.remaining };
}

const CODES = ['forbidden', 'not_found', 'beyond_cap', 'bad_days'] as const;

/** The key of the sentence for what the head refused with, or the general one. */
export function guestProblemKey(code: string | undefined): TranslationKeys {
  const known = CODES.find((candidate) => candidate === code);
  return `com_tenant_settings_guests_error_${known ?? 'failed'}` as TranslationKeys;
}
