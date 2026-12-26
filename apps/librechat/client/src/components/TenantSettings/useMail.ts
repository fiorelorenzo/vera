import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from './useSecretCall';

/**
 * The Email area's calls to the head, which alone sends mail (`docs/administer/mail.md`). The settings themselves are saved like every other,
 * so this sits under the Settings area's own cache key and a save reads it again.
 */
const KEY = ['tenant-settings', 'mail'] as const;
const url = (path = '') => `${apiBaseUrl()}/api/tenant/mail${path}`;

export type MailAnswer = {
  /** The head has a server and a public address to build links from. */
  on: boolean;
  publicAddress: boolean;
  /** The installation's owner: the one who may change the server, or test one. */
  owner: boolean;
  email: string;
  passwordSaved: boolean;
};

export type MailDraft = {
  host?: string;
  port?: number;
  security?: string;
  from?: string;
  user?: string;
  password?: string;
};

export type MailTest = {
  state: 'sent' | 'bounced' | 'refused' | 'unreachable' | 'limited' | 'off' | 'skipped';
  reason?: string;
  code?: number;
  detail?: string;
  to: string;
};

export type DnsState = 'ok' | 'missing' | 'several' | 'weak' | 'unknown' | 'no_selector';

export type DnsRecord = {
  id: 'spf' | 'dkim' | 'dmarc';
  name: string;
  value: string | null;
  state: DnsState;
  found?: string;
};

export type DnsAnswer = { domain: string; records: DnsRecord[] };

export const useMail = () =>
  useQuery<MailAnswer>(KEY, () => request.get(url()), {
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

/** Carries what was typed and not saved, so it is sent without being held (`useSecretCall`). */
export const useMailTest = () =>
  useSecretCall<MailDraft, MailTest>((draft) => request.post(url('/test'), draft));

export const useDnsCheck = () =>
  useSecretCall<{ from: string; dkimSelector?: string }, DnsAnswer>((body) =>
    request.post(url('/dns'), body),
  );
