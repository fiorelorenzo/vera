/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The signed-in person's own version of the first agent. A change shows at once and is put back when the head refuses it. A
 * change of her look also re-reads the startup config, which is where every surface takes the face from. A choice the arrow
 * keys are still walking over is shown at once and sent when the person stops, and never lost: leaving the group, the page
 * or the tab sends it.
 *
 * What is chosen and not yet sent is kept here, outside any component, the latest value of each thing: one queue writes it to
 * the head in order, reading it as it sends, and a page or tab that goes away takes all of it at once. It is dropped when the
 * session ends.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, getTokenHeader, QueryKeys, request } from 'librechat-data-provider';
import type { TFaceLook } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';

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
function sendAway(change: VeraChange): Promise<Response> {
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

type Unsent = {
  change: VeraChange;
  /** What the head held before it: a refusal puts that back. */
  before: VeraData;
  /** The arrow keys are past it: the queue may send it. */
  due: boolean;
  client: QueryClient;
  onSaved: () => void;
  onFailed: () => void;
};

const unsent = new Map<string, Unsent>();
let sending = false;
/** The queue's writes, the ones that left with the page, and the last re-read of the face: what `settleVera` waits for. */
let writing: Promise<void> = Promise.resolve();
let leaving: Promise<unknown> = Promise.resolve();
let reading: Promise<unknown> = Promise.resolve();
let rest: number | undefined;
/** Counts the sessions that ended: the answer to a write of an earlier one is nobody's to hear. */
let session = 0;
let owner: string | undefined;

/** The session ended: what was not sent is dropped, so it never goes out as the next person's. */
export function forgetVeraChoices(): void {
  window.clearTimeout(rest);
  unsent.clear();
  session += 1;
  owner = undefined;
}

/** Who is signed in: another account than the last, with no sign-out between, drops the last one's choices. */
export function setVeraOwner(userId?: string | null): void {
  if (!userId) {
    return;
  }
  if (owner !== undefined && owner !== userId) {
    forgetVeraChoices();
  }
  owner = userId;
}

/** Writes what is due, one at a time and oldest first, each as it reads at the moment it is sent. */
async function drain(): Promise<void> {
  sending = true;
  for (;;) {
    const next = Array.from(unsent).find(([, one]) => one.due);
    if (!next) {
      break;
    }
    const [key, { change, before, client, onSaved, onFailed }] = next;
    unsent.delete(key);
    const of = session;
    try {
      await send(change);
      if (of !== session) {
        continue;
      }
      if (change.part === 'look') {
        reading = client.invalidateQueries([QueryKeys.startupConfig]);
      }
      onSaved();
    } catch {
      if (of !== session) {
        continue;
      }
      /* A newer choice of the same thing stands, and is sent next. */
      if (!unsent.has(key)) {
        client.setQueryData<VeraData>(VERA_KEY, (data) => data && takeBack(data, change, before));
      }
      onFailed();
    }
    /* Once nothing else is to be saved, the head's own record is read again. */
    if (unsent.size === 0) {
      client.invalidateQueries(VERA_KEY);
    }
  }
  sending = false;
}

/** Makes everything chosen due now. */
function flush(): void {
  window.clearTimeout(rest);
  for (const one of unsent.values()) {
    one.due = true;
  }
  /* A queue that is writing takes these too, before it stops. */
  if (!sending) {
    writing = drain();
  }
}

/**
 * Sends everything chosen and answers once it has landed or been refused and, after a change of her look, the face everywhere
 * has been read again: for a page that opens what shows her next.
 */
export async function settleVera(): Promise<void> {
  flush();
  await Promise.all([writing, leaving]);
  await reading;
}

/** The page or the tab is going: everything unsent leaves at once, and the queue no longer holds it. */
function sendAllAway(): void {
  window.clearTimeout(rest);
  const left = Array.from(unsent.values());
  unsent.clear();
  const sends = left.map(({ change, client, onFailed }) => {
    const read = () => {
      client.invalidateQueries(VERA_KEY);
      reading = client.invalidateQueries([QueryKeys.startupConfig]);
    };
    return sendAway(change).then(
      (answer) => {
        if (!answer.ok) {
          onFailed();
        }
        read();
      },
      () => {
        onFailed();
        read();
      },
    );
  });
  leaving = Promise.all(sends);
}

window.addEventListener('pagehide', sendAllAway);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    sendAllAway();
  }
});

/**
 * Saves the person's choices: `save(change)` at once, `save(change, true)` for one the arrow keys may still walk past, which
 * goes after `SETTLE_MS` of rest or on `flush()`. Writes reach the head in the order they were made.
 */
export function useVeraSave({ onSaved, onFailed }: { onSaved: () => void; onFailed: () => void }) {
  const client = useQueryClient();

  useEffect(() => flush, []);

  const save = (change: VeraChange, later = false) => {
    client.cancelQueries(VERA_KEY);
    const data = client.getQueryData<VeraData>(VERA_KEY);
    if (!data) {
      return;
    }
    if ('reset' in change) {
      /* Putting a whole part back leaves nothing of it to send. */
      for (const key of unsent.keys()) {
        if (key.startsWith(`${change.part}.`)) {
          unsent.delete(key);
        }
      }
    }
    let key = `${change.part}.`;
    if (change.part === 'tools') {
      key += change.server;
    } else if ('key' in change) {
      key += change.key;
    }
    const before = unsent.get(key)?.before ?? data;
    unsent.set(key, { change, before, due: !later, client, onSaved, onFailed });
    client.setQueryData<VeraData>(VERA_KEY, applyChange(data, change));
    window.clearTimeout(rest);
    if (later) {
      rest = window.setTimeout(flush, SETTLE_MS);
    } else {
      flush();
    }
  };

  return { save, flush };
}
