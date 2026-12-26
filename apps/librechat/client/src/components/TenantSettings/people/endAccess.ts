import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { Job } from '../types';
import type { TranslationKeys } from '~/hooks';
import type { RestartClass } from '../reach';

/**
 * Ending a person's access completely (`docs/administer/multi-user.md`, "Ending a person's access"): the head locks the person out at once (their open
 * tab is refused at its next request, no sign-in works), then asks the Settings service to take the address out of the rosters, which is
 * the change History shows. An action with its own confirmation, not a staged change.
 */

/**
 * The restart class of the roster change ending access applies (the address leaves `roles[].members`): the dialog says it before the confirm, in the
 * bar's own words for that class. `reach.parity.test.ts` fails when the service's class for that path is another one.
 */
export const END_ACCESS_RESTART: RestartClass = 'render';

export type EndAccessResult = {
  ended: true;
  email: string;
  /** The file's half: `unchanged` when nothing listed the person any more, else the job that applies the change. */
  settings?: { unchanged?: boolean; job?: Job };
};

const URL_OF = () => `${apiBaseUrl()}/api/tenant/people/end-access`;

/** What a failed answer said: the refusal's `code`, and whether the person is already locked out although the file was not changed. */
export function endAccessFailure(error: unknown): {
  code: string | undefined;
  ended: boolean;
  job: Job | undefined;
} {
  const data = (
    error as {
      response?: {
        data?: { code?: string; ended?: boolean; settings?: { job?: Job } };
      };
    } | null
  )?.response?.data;
  return { code: data?.code, ended: data?.ended === true, job: data?.settings?.job };
}

export function useEndAccess() {
  const queryClient = useQueryClient();
  return useMutation<EndAccessResult, unknown, { email: string }>(
    (body) => request.post(URL_OF(), body),
    {
      // Both halves change what People shows: the head's accounts and links, and the Settings service's roster.
      onSettled: () => {
        void queryClient.invalidateQueries(['tenant-invites']);
        void queryClient.invalidateQueries(['tenant-settings']);
      },
    },
  );
}

const CODES = ['forbidden', 'owner', 'beyond', 'self', 'not_listed'] as const;

/** The key of the sentence for what the head refused with, or the general one. */
export function endAccessProblemKey(code: string | undefined, ended: boolean): TranslationKeys {
  if (ended && code === 'last_sender') {
    return 'com_tenant_settings_people_end_error_last_sender' as TranslationKeys;
  }
  if (ended) {
    return (
      code === 'incomplete'
        ? 'com_tenant_settings_people_end_error_incomplete'
        : 'com_tenant_settings_people_end_error_half'
    ) as TranslationKeys;
  }
  const known = CODES.find((candidate) => candidate === code);
  return `com_tenant_settings_people_end_error_${known ?? 'failed'}` as TranslationKeys;
}
