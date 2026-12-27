/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The signed-in person's own version of the first agent. A change shows at once and is put back when the head refuses it. A
 * change of her look also re-reads the startup config, which is where every surface takes the face from. A choice the arrow
 * keys are still walking over is shown at once and sent when the person stops, and never lost: leaving the group, the page
 * or the tab sends it.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, getTokenHeader, QueryKeys, request } from 'librechat-data-provider';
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

/** What a change asks of the head. */
function requestOf(change: VeraChange): { path: string; body?: object } {
  if (change.part === 'tools') {
    return { path: '/tools', body: { server: change.server, on: change.on } };
  }
  if ('reset' in change) {
    return { path: `/${change.part}` };
  }
  return { path: `/${change.part}`, body: { [change.key]: change.value } };
}

function send(change: VeraChange): Promise<VeraChoices> {
  const { path, body } = requestOf(change);
  return body ? request.put(url(path), body) : request.delete(url(path));
}

/** As `send`, by a request the browser finishes even if the page is gone. */
function sendAway(change: VeraChange): Promise<unknown> {
  const { path, body } = requestOf(change);
  return fetch(url(path), {
    method: body ? 'PUT' : 'DELETE',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', Authorization: getTokenHeader() ?? '' },
    ...(body && { body: JSON.stringify(body) }),
  });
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

/** `data` with what `change` touched as it was in `before`. */
function takeBack(data: VeraData, change: VeraChange, before: VeraData): VeraData {
  if (change.part === 'tools') {
    const on = !before.off.includes(change.server);
    return applyChange(data, { ...change, on });
  }
  if ('reset' in change) {
    return change.part === 'answer'
      ? { ...data, answer: before.answer }
      : { ...data, look: before.look };
  }
  const held = change.part === 'answer' ? before.answer : before.look?.own;
  const value = (held as Record<string, string | boolean> | undefined)?.[change.key] ?? null;
  return applyChange(data, { ...change, value } as VeraChange);
}

/** How long after the last arrow key a choice is sent. */
export const SETTLE_MS = 500;

type Waiting = { change: VeraChange; before: VeraData };

/**
 * Saves the person's choices: `save(change)` at once, `save(change, true)` for one the arrow keys may still walk past, which
 * goes after `SETTLE_MS` of rest or on `flush()`. Writes reach the head in the order they were made.
 */
export function useVeraSave({ onSaved, onFailed }: { onSaved: () => void; onFailed: () => void }) {
  const queryClient = useQueryClient();
  const waiting = useRef(new Map<string, Waiting>());
  const timer = useRef<number>();
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const { mutate } = useMutation(
    ({ change }: Waiting) => {
      const next = queue.current.then(
        () => send(change),
        () => send(change),
      );
      queue.current = next;
      return next;
    },
    {
      mutationKey: VERA_KEY,
      onError: (_error, { change, before }) => {
        queryClient.setQueryData<VeraData>(
          VERA_KEY,
          (data) => data && takeBack(data, change, before),
        );
        onFailed();
      },
      onSuccess: (_choices, { change }) => {
        if (change.part === 'look') {
          queryClient.invalidateQueries([QueryKeys.startupConfig]);
        }
        onSaved();
      },
      onSettled: () => {
        /* Once nothing else is being saved, the head's own record is read again. */
        if (waiting.current.size === 0 && queryClient.isMutating({ mutationKey: VERA_KEY }) <= 1) {
          queryClient.invalidateQueries(VERA_KEY);
        }
      },
    },
  );

  /** Takes what waits to be sent, oldest first. */
  const take = useCallback(() => {
    window.clearTimeout(timer.current);
    const taken = [...waiting.current.values()];
    waiting.current.clear();
    return taken;
  }, []);

  const flush = useCallback(() => take().forEach((one) => mutate(one)), [mutate, take]);

  useEffect(() => {
    const away = () => {
      for (const { change } of take()) {
        sendAway(change).then(() => {
          queryClient.invalidateQueries(VERA_KEY);
          queryClient.invalidateQueries([QueryKeys.startupConfig]);
        });
      }
    };
    const hidden = () => document.visibilityState === 'hidden' && away();
    window.addEventListener('pagehide', away);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', away);
      document.removeEventListener('visibilitychange', hidden);
      flush();
    };
  }, [flush, take, queryClient]);

  const save = useCallback(
    (change: VeraChange, later = false) => {
      queryClient.cancelQueries(VERA_KEY);
      const data = queryClient.getQueryData<VeraData>(VERA_KEY);
      if (!data) {
        return;
      }
      if ('reset' in change) {
        /* Putting a whole part back leaves nothing of it to send. */
        for (const key of waiting.current.keys()) {
          if (key.startsWith(`${change.part}.`)) {
            waiting.current.delete(key);
          }
        }
      }
      let key = `${change.part}.`;
      if (change.part === 'tools') {
        key += change.server;
      } else if ('key' in change) {
        key += change.key;
      }
      /* The first step of a walk keeps what the head held: a refusal puts that back. */
      const before = waiting.current.get(key)?.before ?? data;
      waiting.current.set(key, { change, before });
      queryClient.setQueryData<VeraData>(VERA_KEY, applyChange(data, change));
      window.clearTimeout(timer.current);
      if (later) {
        timer.current = window.setTimeout(flush, SETTLE_MS);
      } else {
        flush();
      }
    },
    [flush, queryClient],
  );

  return { save, flush };
}
