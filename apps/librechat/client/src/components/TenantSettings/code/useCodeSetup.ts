import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

export type PairedMachine = {
  key: string;
  name: string;
  online: boolean;
  running: number;
  seenAt: string | null;
  /** What its container engine has, as it last said; null while it has not. */
  memoryMb: number | null;
  /** The most cards its owner lets it hold (`vera code enable --capacity`); null where Settings alone says. */
  ceiling: number | null;
  /** Why it takes no card, in its runner's words; null or absent when it can. */
  unable?: string | null;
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
