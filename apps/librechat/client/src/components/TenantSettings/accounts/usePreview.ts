import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TModelChoiceGroup } from 'librechat-data-provider';
import { ACCOUNTS_KEY } from './useAccounts';
import type { ProxyState } from './types';

/**
 * What `GET /api/tenant/accounts/choices?person=<email>` answers (the Settings service's `/v1/accounts/choices`): the model picker as that
 * person gets it, one group per account, plan or key they may use. Only an administrator may ask about someone else.
 */
export type PickerPreview = {
  person: string;
  /** The role the person is read under: a declared role's name, or `member`. */
  role: string;
  proxy: { state: ProxyState };
  groups: TModelChoiceGroup[];
};

/** The service decides; a 4xx is an answer to show, not a failure to retry. */
const retry = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/**
 * The picker a chosen person gets. Under `ACCOUNTS_KEY`, so whatever refreshes the accounts (a grant saved, an account added or removed)
 * refreshes the preview too. Nothing is asked until a person is chosen, and a read is never reused as fresh: it is what the preview is for.
 */
export function usePickerPreview(person: string | null) {
  return useQuery<PickerPreview>(
    [...ACCOUNTS_KEY, 'choices', person],
    () =>
      request.get(
        `${apiBaseUrl()}/api/tenant/accounts/choices?person=${encodeURIComponent(person ?? '')}`,
      ),
    {
      enabled: person !== null,
      retry,
      staleTime: 0,
      refetchOnWindowFocus: false,
    },
  );
}
