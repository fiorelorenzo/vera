/**
 * TENANT-ONLY. What the first screen is drawn from, kept on this device so a reload draws the app at
 * once and reads it again behind it: the config, the roles, the endpoints, the voices and the quick
 * prompts of the signed-in person. Never a chat's title or messages. One person and one build at a
 * time; signing out removes it.
 */
import { PermissionBits, QueryKeys } from 'librechat-data-provider';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { QUICK_PROMPTS_KEY } from '~/data-provider/QuickPrompts';
import type { QuickPromptsAnswer } from '~/data-provider/QuickPrompts';

export const BOOT_COPY_KEY = 'boot-copy';

type BootCopy = { user: string; build: string; entries: Array<[QueryKey, unknown]> };

/** Who the copy may be written for: nobody once the session has ended, whatever still answers. */
let owner: string | null = null;
let restored = false;

/** The entry script's hashed name: a release reads nothing an earlier one kept. */
const build = (): string =>
  document.querySelector('script[type="module"][src*="assets/index"]')?.getAttribute('src') ?? 'dev';

export function isKept(key: QueryKey): boolean {
  switch (key[0]) {
    case QueryKeys.startupConfig:
      return key[1] === true;
    case QueryKeys.endpoints:
      return key.length === 1;
    case QueryKeys.roles:
      return key.length === 2;
    case QueryKeys.agents: {
      const params = key[1] as Record<string, unknown> | undefined;
      return (
        params?.requiredPermission === PermissionBits.VIEW && Object.keys(params).length === 1
      );
    }
    default:
      return key[0] === QUICK_PROMPTS_KEY[0] && key[1] === QUICK_PROMPTS_KEY[1];
  }
}

/** A quick prompt names the conversation it comes from, which is a chat's title: that part stays off the device. */
function withoutTitles(key: QueryKey, data: unknown): unknown {
  if (key[0] !== QUICK_PROMPTS_KEY[0]) {
    return data;
  }
  const answer = data as QuickPromptsAnswer;
  return { ...answer, prompts: answer.prompts.map(({ origin: _origin, ...prompt }) => prompt) };
}

/**
 * Puts the copy of `user` into the empty query cache, marked old so it is read again. Anybody else's
 * copy, or an earlier build's, is deleted unread.
 */
export function restoreBootCopy(queryClient: QueryClient, user: string): void {
  owner = user;
  restored = false;
  try {
    const stored = JSON.parse(localStorage.getItem(BOOT_COPY_KEY) ?? 'null') as BootCopy | null;
    if (stored == null) {
      return;
    }
    if (stored.user !== user || stored.build !== build()) {
      localStorage.removeItem(BOOT_COPY_KEY);
      return;
    }
    for (const [key, data] of stored.entries) {
      if (queryClient.getQueryData(key) === undefined) {
        queryClient.setQueryData(key, data, { updatedAt: 0 });
        restored = true;
      }
    }
  } catch {
    /* Storage refused or a copy nobody can read: this load starts from nothing. */
  }
}

/** Whether this session's screen was drawn from the copy. */
export const hasBootCopy = (): boolean => restored;

export function clearBootCopy(): void {
  owner = null;
  restored = false;
  try {
    localStorage.removeItem(BOOT_COPY_KEY);
  } catch {
    /* A browser that refuses storage kept nothing. */
  }
}

function write(queryClient: QueryClient, user: string): void {
  if (owner !== user) {
    return;
  }
  const entries = queryClient
    .getQueryCache()
    .getAll()
    .filter((query) => isKept(query.queryKey) && query.state.data !== undefined)
    .map((query): [QueryKey, unknown] => [
      query.queryKey,
      withoutTitles(query.queryKey, query.state.data),
    ]);
  try {
    localStorage.setItem(BOOT_COPY_KEY, JSON.stringify({ user, build: build(), entries }));
  } catch {
    /* Full or refused storage: the next load starts from nothing. */
  }
}

/** Writes the copy whenever one of its reads answers, for as long as `user` is signed in. */
export function keepBootCopy(queryClient: QueryClient, user: string): () => void {
  owner = user;
  write(queryClient, user);
  return queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      isKept(event.query.queryKey)
    ) {
      write(queryClient, user);
    }
  });
}
