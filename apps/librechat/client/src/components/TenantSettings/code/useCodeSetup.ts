import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

export type PairedMachine = {
  key: string;
  name: string;
  online: boolean;
  running: number;
  seenAt: string | null;
};

/** What the code service says that the tenant file does not (`GET /api/tenant/code/setup`); `machines` is null for who may not see people's machines. */
export type CodeSetup = {
  trackers: { id: string; ok: boolean }[];
  machines: PairedMachine[] | null;
};

export const useCodeSetup = () =>
  useQuery<CodeSetup>(
    ['tenant-code-setup'],
    () => request.get(`${apiBaseUrl()}/api/tenant/code/setup`),
    { retry: false, staleTime: 15_000, refetchInterval: 60_000 },
  );
