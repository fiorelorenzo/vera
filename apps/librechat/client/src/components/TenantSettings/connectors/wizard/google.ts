import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { answerOnly } from '../../useSecretCall';
import { settings } from './api';

/**
 * What the Google account wizard asks of the Settings service (`docs/servers/settings.md`, LOR-800). The service owns every rule; the head
 * draws what it answers. The client file Google gives is the one secret here: it goes in the body of one PUT and nowhere else.
 */
const KEY = ['tenant-settings', 'google-accounts'] as const;

export type GoogleAccount = { server: string; email: string | null; port: number; ready: boolean };

export type GoogleAccountsAnswer =
  | {
      enabled: true;
      /** The port the next account listens on. */
      nextPort: number;
      /** Every server name of the installation: a new account's name is made unique among them. */
      taken: string[];
      accounts: GoogleAccount[];
      /** Whether the installation runs browsers a sign-in can be opened on. Which of the person's own is signed in to the account is read from the browsers list. */
      browsers: { enabled: boolean };
    }
  | { enabled: false; reason: string };

/** The accounts of this installation and what the next one needs. Read when the wizard opens, so the port and the names are current. */
export const useGoogleAccounts = (enabled: boolean) =>
  useQuery<GoogleAccountsAnswer>(KEY, () => request.get(settings('/google-accounts')), {
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

/**
 * The one place the client file is sent. It is a plain call, not a react-query mutation: a mutation keeps its variables in the client's mutation cache
 * until its observer goes away (`reset()` does not drop them), and the file must not be in any cache. An error carries the service's answer only.
 */
export function useSaveGoogleClient() {
  return useCallback(async (body: { server: string; file: string }) => {
    try {
      const saved: { saved: boolean; clientFile: string } = await request.put(
        settings('/google-accounts/client'),
        body,
      );
      return saved;
    } catch (error) {
      throw answerOnly(error);
    }
  }, []);
}

/** Takes back a client file saved for an account that was never added. The service refuses (409 `in_use`) one a server of the configuration names. */
export function useRemoveGoogleClient() {
  return useMutation<{ removed: boolean }, unknown, string>((server) =>
    request.delete(settings(`/google-accounts/client/${encodeURIComponent(server)}`)),
  );
}

export type FlowStatus = 'waiting' | 'linking' | 'signed-in' | 'failed' | 'cancelled' | 'expired';
export type FlowCode =
  | 'not_ready'
  | 'wrong_account'
  | 'denied'
  | 'bad_address'
  | 'failed'
  | 'timeout';

export type SignInFlow = {
  id: string;
  server: string;
  email: string;
  status: FlowStatus;
  /** Google's authorization address while `waiting` (client id, scopes, state: not secret). */
  link: string | null;
  /** The browser profile the flow reads the sign-in from; null when the person pastes the address themselves. */
  profile: string | null;
  code: FlowCode | null;
  /** The account that signed in, once it has. */
  as: string | null;
  expiresAt: string;
};

/** A flow is open while it waits for the person or for the service. */
export const flowOpen = (flow: Pick<SignInFlow, 'status'> | undefined): boolean =>
  flow !== undefined && (flow.status === 'waiting' || flow.status === 'linking');

/** How often the page reads an open flow: reading it is what moves it on (the service looks at the profile's tabs). */
export const SIGN_IN_POLL_MS = 2000;

const flowKey = (id: string | null) => [...KEY, 'sign-in', id] as const;

/** Starts a sign-in. With `profile` the service reads the sign-in from that browser profile; without it the flow waits for a pasted address. */
export function useStartGoogleSignIn() {
  return useMutation<{ flow: SignInFlow }, unknown, { server: string; profile?: string }>((body) =>
    request.post(settings('/google-accounts/sign-ins'), body),
  );
}

/** One flow of the caller's own, read every two seconds while it is open (reading advances it). A flow the service no longer knows is an error (404). */
export const useGoogleSignIn = (id: string | null) =>
  useQuery<SignInFlow>(
    flowKey(id),
    async () => {
      const answer: { flow: SignInFlow } = await request.get(
        settings(`/google-accounts/sign-ins/${id}`),
      );
      return answer.flow;
    },
    {
      enabled: id !== null,
      retry: false,
      cacheTime: 0,
      refetchOnWindowFocus: false,
      refetchInterval: (flow) => (flowOpen(flow) ? SIGN_IN_POLL_MS : false),
    },
  );

/**
 * The address the browser ended on, for a sign-in that is not read from a profile. It holds Google's one-time code, so it is sent as the client file is:
 * a plain call that keeps nothing, with an error that carries the answer only. A wrong one is a soft answer (`code: bad_address`, still waiting).
 */
export function useSendGoogleAddress() {
  const client = useQueryClient();
  return useCallback(
    async (id: string, address: string) => {
      try {
        const answer: { flow: SignInFlow } = await request.post(
          settings(`/google-accounts/sign-ins/${id}/address`),
          { address },
        );
        client.setQueryData(flowKey(answer.flow.id), answer.flow);
        return answer.flow;
      } catch (error) {
        throw answerOnly(error);
      }
    },
    [client],
  );
}

export function useCancelGoogleSignIn() {
  const client = useQueryClient();
  return useMutation<{ flow: SignInFlow }, unknown, string>(
    (id) => request.delete(settings(`/google-accounts/sign-ins/${id}`)),
    { onSuccess: ({ flow }) => client.setQueryData(flowKey(flow.id), flow) },
  );
}
