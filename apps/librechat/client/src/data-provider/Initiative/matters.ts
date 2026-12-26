/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * What Vera's rounds hold for the signed-in person (`GET /api/tenant/initiative/matters`) and what the person says of one. The
 * answer is empty where the rounds are off.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

export type MatterWork = { kind: 'file'; path: string } | { kind: 'question'; text: string };

export interface Matter {
  id: string;
  voice: string;
  voiceLabel: string;
  title: string;
  summary: string;
  deadline?: string;
  work: MatterWork[];
  sources: Array<{ kind: string; ref: string }>;
}

export interface MatterRow extends Matter {
  state: 'blocking' | 'waiting';
  /** What the others have to do with it: a link or a clash. */
  note?: string;
  also?: Matter[];
}

export interface MattersAnswer {
  /** The opening line and the ids of the matters it speaks of. */
  line: { text: string; about: string[] } | null;
  /** Only on the copy kept on this device (`Boot/bootCopy.ts`), which holds no word of a matter: how many rows to hold room for. */
  held?: number;
  rows: MatterRow[];
  checked: Array<Pick<Matter, 'id' | 'voice' | 'voiceLabel' | 'title'>>;
}

export type MatterAction = 'done' | 'put_off' | 'not_interested';

export const MATTERS_KEY = ['tenant', 'initiative', 'matters'] as const;

const url = () => `${apiBaseUrl()}/api/tenant/initiative/matters`;

export function useMattersQuery(enabled: boolean) {
  return useQuery<MattersAnswer>(MATTERS_KEY, () => request.get<MattersAnswer>(url()), {
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * Records what the person says of these matters: one row may hold several. The list is read again only once all are recorded,
 * without holding the answer back: a row that left before it said what became of it would read as gone, and one that failed
 * half way stays to say so.
 */
export function useMatterAction() {
  const queryClient = useQueryClient();
  return useMutation(
    async ({ ids, action }: { ids: string[]; action: MatterAction }) => {
      for (const id of ids) {
        await request.post(`${url()}/${id}`, { action });
      }
    },
    {
      onSuccess: () => {
        void queryClient.invalidateQueries(MATTERS_KEY);
      },
    },
  );
}
