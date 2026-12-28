import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { MailState } from './MailNote';

/**
 * The head's invite and reset links (`docs/administer/multi-user.md`, "Adding a person with a link"): what is pending, which listed people have
 * an account, and making or stopping a link. The server decides who may make one for whom; this only asks, and words what it says.
 */

export type LinkKind = 'invite' | 'reset';

export type PendingLink = {
  email: string;
  /** `verify`: a new address waiting to be confirmed, which only the change of an address makes. */
  kind: LinkKind | 'verify';
  role: string | null;
  expiresAt: string;
};

export type InviteState = {
  pending: PendingLink[];
  /** Lowercase addresses of the listed people who already have an account. */
  accounts: string[];
  /** How long each kind of link lives, in hours. */
  lifetimeHours: Record<LinkKind, number>;
  /** People sign in with a password here (`email-only`); with Google there is no password to reset. */
  passwords: boolean;
  /** Company sign-in only: who may join (`auth.joinPolicy`); null where people have passwords. */
  joinPolicy: 'domain' | 'roster' | null;
  /** Where mail is configured: what became of the last mail to each address. */
  mail?: { last: Record<string, MailState> };
};

export type MadeLink = {
  /** Absent for a person who has an account of their own: it went to their mailbox and is shown to nobody else. */
  link?: string;
  kind: LinkKind;
  email: string;
  role: string | null;
  expiresAt: string;
  /** Where mail is configured: what became of mailing the link. */
  mail?: MailState;
};

const KEY = ['tenant-invites'] as const;
const url = () => `${apiBaseUrl()}/api/tenant/invites`;

/** The pending links and the accounts, for someone who manages users; a 403 or 404 means the page offers no link at all. */
export function useInvites(enabled: boolean) {
  return useQuery<InviteState>(KEY, () => request.get(url()), {
    enabled,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
}

/** Makes a link. The answer is the only time the link exists in clear: it is shown, never stored by the page. */
export function useMakeLink() {
  const queryClient = useQueryClient();
  return useMutation<MadeLink, unknown, { email: string; kind: LinkKind }>(
    (body) => request.post(url(), body),
    { onSuccess: () => queryClient.invalidateQueries(KEY) },
  );
}

const CODES = [
  'forbidden',
  'owner',
  'beyond',
  'no_role',
  'has_account',
  'erasing',
  'no_account',
  'passwords_off',
  'not_local',
  'person_account',
  'needs_mail',
] as const;

/** The key of the sentence for what the server refused with (`data.code`), or the general one. */
export function linkProblemKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
  const known = CODES.find((candidate) => candidate === code);
  return `com_tenant_settings_people_link_error_${known ?? 'failed'}` as TranslationKeys;
}

/**
 * What a person's row offers: the first link of an account that does not exist yet, or a reset for one that does (with a password).
 * With company sign-in there is no link and no password: a listed person with no account is `waiting` for their first sign-in, which
 * is what makes the account, and one who has signed in has nothing to offer.
 */
export function rowAction(
  email: string,
  state: InviteState | undefined,
): { kind: LinkKind; pending: PendingLink | null } | { kind: 'waiting'; pending: null } | null {
  if (!state) {
    return null;
  }
  const hasAccount = state.accounts.includes(email.toLowerCase());
  if (!state.passwords) {
    return hasAccount ? null : { kind: 'waiting', pending: null };
  }
  const kind: LinkKind = hasAccount ? 'reset' : 'invite';
  const pending =
    state.pending.find((p) => p.email === email.toLowerCase() && p.kind === kind) ?? null;
  return { kind, pending };
}
