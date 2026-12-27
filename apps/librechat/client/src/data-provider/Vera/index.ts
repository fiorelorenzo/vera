/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The signed-in person's own version of the first agent. A change shows at once and is put back when the head refuses it. A
 * change of her look also re-reads the startup config, which is where every surface takes the face from.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, QueryKeys, request } from 'librechat-data-provider';
import type { TFaceLook } from 'librechat-data-provider';

export type VeraLook = Partial<TFaceLook>;

export type VeraAnswerStyle = {
  length?: 'brief' | 'full';
  tone?: 'warm' | 'direct';
  address?: 'informal' | 'formal';
};

export type VeraService = { name: string; title: string; mine: boolean };

export type VeraChoices = { look: VeraLook; answer: VeraAnswerStyle; off: string[] };

export type VeraData = {
  agentId: string;
  /** `starting` is what the installation gives her; `null` for the whole where faces are off. */
  look: { own: VeraLook; starting: TFaceLook | null } | null;
  answer: VeraAnswerStyle;
  off: string[];
  services: VeraService[];
};

/** One change: a part of her look or of her answers (`null` puts it back), a whole part put back, or a service. */
export type VeraChange =
  | { part: 'look'; key: keyof TFaceLook; value: string | boolean | null }
  | { part: 'answer'; key: keyof VeraAnswerStyle; value: string | null }
  | { part: 'tools'; server: string; on: boolean }
  | { part: 'look' | 'answer'; reset: true };

export const VERA_KEY = ['tenant', 'vera'] as const;

const url = (path = '') => `${apiBaseUrl()}/api/tenant/vera${path}`;

export function useVeraQuery(enabled: boolean) {
  return useQuery<VeraData>(VERA_KEY, () => request.get<VeraData>(url()), {
    enabled,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

function send(change: VeraChange): Promise<VeraChoices> {
  if (change.part === 'tools') {
    return request.put(url('/tools'), { server: change.server, on: change.on });
  }
  if ('reset' in change) {
    return request.delete(url(`/${change.part}`));
  }
  return request.put(url(`/${change.part}`), { [change.key]: change.value });
}

/** `part` without `key`, or with it set to `value`. */
const withValue = <T extends object>(part: T, key: string, value: unknown): T => {
  const next = { ...part } as Record<string, unknown>;
  if (value === null) {
    delete next[key];
  } else {
    next[key] = value;
  }
  return next as T;
};

/** What the page shows while the head is asked. */
export function applyChange(data: VeraData, change: VeraChange): VeraData {
  if (change.part === 'tools') {
    const off = data.off.filter((name) => name !== change.server);
    return { ...data, off: change.on ? off : [...off, change.server] };
  }
  if (change.part === 'answer') {
    return {
      ...data,
      answer: 'reset' in change ? {} : withValue(data.answer, change.key, change.value),
    };
  }
  if (data.look == null) {
    return data;
  }
  const own = 'reset' in change ? {} : withValue(data.look.own, change.key, change.value);
  return { ...data, look: { ...data.look, own } };
}

export function useVeraMutation({
  onSaved,
  onFailed,
}: {
  onSaved: () => void;
  onFailed: () => void;
}) {
  const queryClient = useQueryClient();
  return useMutation(send, {
    mutationKey: VERA_KEY,
    onMutate: async (change) => {
      await queryClient.cancelQueries(VERA_KEY);
      const before = queryClient.getQueryData<VeraData>(VERA_KEY);
      if (before) {
        queryClient.setQueryData<VeraData>(VERA_KEY, applyChange(before, change));
      }
      return { before };
    },
    onError: (_error, _change, context) => {
      if (context?.before) {
        queryClient.setQueryData<VeraData>(VERA_KEY, context.before);
      }
      onFailed();
    },
    onSuccess: (_choices, change) => {
      if (change.part === 'look') {
        queryClient.invalidateQueries([QueryKeys.startupConfig]);
      }
      onSaved();
    },
    onSettled: () => {
      /* Once nothing else is being saved, the head's own record is read again: two changes may have crossed. */
      if (queryClient.isMutating({ mutationKey: VERA_KEY }) <= 1) {
        queryClient.invalidateQueries(VERA_KEY);
      }
    },
  });
}
