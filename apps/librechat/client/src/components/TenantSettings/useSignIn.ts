import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from './useSecretCall';

/** How people sign in, as the Settings service answers it (`src/services/settings/sign-in.mjs`): the client only to the owner. */
export type SignInView = {
  owner: boolean;
  redirectUri?: string;
  clientId?: string | null;
  secretSet?: boolean;
};

export type SignInResult =
  | {
      ok: true;
      at: string;
      email: string;
      name: string | null;
      emailVerified: true | null;
      domain: { name: string; allowed: boolean };
      listed: { role: string; kind: 'admin' | 'member' | 'custom' } | null;
      group?: boolean;
    }
  | { ok: false; at: string; code: string; detail?: string };

export type SignInTest = { status: 'waiting' } | { status: 'done'; result: SignInResult };

type Start = { clientId?: string; clientSecret?: string; allowedDomains: string[] };

const KEY = ['tenant-settings', 'sign-in'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings/sign-in${path}`;

export const useSignInView = () =>
  useQuery<SignInView>([...KEY], () => request.get(url('')), { staleTime: 15_000 });

/** Starts a test. The typed secret travels in the request alone (`useSecretCall`), and nothing answers it back. */
export const useStartSignInTest = () =>
  useSecretCall<Start, { id: string; url?: string }>((body) => request.post(url('/test'), body));

/** A started test, asked until the provider has answered. */
export const useSignInTest = (id: string | null) =>
  useQuery<SignInTest>([...KEY, 'test', id], () => request.get(url(`/test/${id}`)), {
    enabled: id !== null,
    retry: false,
    cacheTime: 0,
    refetchInterval: (data) => (data?.status === 'done' ? false : 1500),
  });
