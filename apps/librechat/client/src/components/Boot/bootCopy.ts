/**
 * TENANT-ONLY. What the first screen is drawn from, kept on this device so a reload draws the app at
 * once and reads it again behind it: the config, the roles, the endpoints, the voices, the voice a chat
 * was set up with, the plan account the next turn uses, the person's teams, the quick prompts and the matters of Vera's
 * rounds. Never a chat's title or messages, nor the words of a prompt written from them or of a matter:
 * of those only how many there are, so their room is held. One person and one build at a time; signing out removes it, in every tab.
 */
import { PermissionBits, QueryKeys } from 'librechat-data-provider';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { QUICK_PROMPTS_KEY } from '~/data-provider/QuickPrompts';
import type { QuickPromptsAnswer } from '~/data-provider/QuickPrompts';
import { MATTERS_KEY } from '~/data-provider/Initiative/matters';
import type { MattersAnswer } from '~/data-provider/Initiative/matters';
import { TEAMS_KEY } from '~/data-provider/Teams';

export const BOOT_COPY_KEY = 'boot-copy';
/**
 * When a restored read was last answered: as old as can be, so it is read again, and not 0, which React Query takes for
 * never answered and calls `loading` while it reads again (the screen would wait, and draw its spinners).
 */
export const COPIED_AT = 1;

type BootCopy = { user: string; build: string; entries: Array<[QueryKey, unknown]> };

/** Who the copy may be written for: nobody once the session has ended, whatever still answers. */
let owner: string | null = null;
let restored = false;

/**
 * Whose copy it is. The token refresh answers with the stored record, which has `_id` alone; the user
 * query that follows adds `id`. The copy has to be read back before that second answer.
 */
export const ownerOf = (user: object | null | undefined): string | undefined => {
  const { id, _id } = (user ?? {}) as { id?: string; _id?: string };
  return id ?? _id;
};

/** The entry script's hashed name: a release reads nothing an earlier one kept. */
const build = (): string =>
  document.querySelector('script[type="module"][src*="assets/index"]')?.getAttribute('src') ??
  'dev';

const isMatters = (key: QueryKey): boolean =>
  key.length === MATTERS_KEY.length && MATTERS_KEY.every((part, index) => key[index] === part);

export function isKept(key: QueryKey): boolean {
  switch (key[0]) {
    case QueryKeys.startupConfig:
      return key[1] === true;
    case QueryKeys.endpoints:
      return key.length === 1;
    case QueryKeys.roles:
      return key.length === 2;
    /* One voice by id, as the model chip and the greeting read it. Only the fields of `VOICE_FIELDS` are written. */
    case QueryKeys.agent:
      return key.length === 2;
    /* Until it is in, the microphone is drawn off. */
    case QueryKeys.customConfigSpeech:
      return key.length === 1;
    case 'tenant-accounts':
      return key[1] === 'next';
    /* The person's teams, so a reload draws their names where they were. */
    case TEAMS_KEY[0]:
      return key.length === 1;
    case QueryKeys.agents: {
      const params = key[1] as Record<string, unknown> | undefined;
      return params?.requiredPermission === PermissionBits.VIEW && Object.keys(params).length === 1;
    }
    default:
      return (key[0] === QUICK_PROMPTS_KEY[0] && key[1] === QUICK_PROMPTS_KEY[1]) || isMatters(key);
  }
}

/**
 * What is written of a voice read by id: the head's basic view and no more. Saving a voice puts the editor's answer,
 * instructions included, under the same key, so what may be written is named rather than what may not.
 */
const VOICE_FIELDS = [
  '_id',
  'id',
  'name',
  'description',
  'avatar',
  'provider',
  'model',
  'category',
  'conversation_starters',
  'isPublic',
];
/** And of its parameters, what the reasoning control draws from. */
const PARAMETER_FIELDS = [
  'effort',
  'reasoning_effort',
  'thinking',
  'thinkingBudget',
  'thinkingLevel',
];

const only = (record: object, fields: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => fields.includes(name)));

function voice(data: object): object {
  const { model_parameters: parameters } = data as { model_parameters?: object };
  return {
    ...only(data, VOICE_FIELDS),
    ...(parameters ? { model_parameters: only(parameters, PARAMETER_FIELDS) } : {}),
  };
}

/**
 * A prompt written for the person (`source`) is made of what their chats say, and names one: such a
 * set is kept without its words, as that many blank prompts, which the screen draws as empty cards of
 * the same size until the head answers.
 */
function kept(key: QueryKey, data: unknown): unknown {
  if (key[0] === QueryKeys.agent) {
    return voice(data as object);
  }
  if (isMatters(key)) {
    const { line, rows, held } = data as MattersAnswer;
    return {
      line: line && { text: '', about: [] },
      rows: [],
      checked: [],
      held: held ?? rows.length,
    };
  }
  if (key[0] !== QUICK_PROMPTS_KEY[0]) {
    return data;
  }
  const answer = data as QuickPromptsAnswer;
  if (!answer.prompts.some((prompt) => prompt.source != null)) {
    return answer;
  }
  return { ...answer, prompts: answer.prompts.map(() => ({ text: '', source: null })) };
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
        queryClient.setQueryData(key, data, { updatedAt: COPIED_AT });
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
    /* "No teams here" is never kept: a restored one is not asked again, so teams turned on since would never show. */
    .filter((query) => query.queryKey[0] !== TEAMS_KEY[0] || query.state.data !== null)
    .map((query): [QueryKey, unknown] => [query.queryKey, kept(query.queryKey, query.state.data)]);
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
  /* Another tab signing out removes the copy: this one, still signed in until it asks, must not put it back. */
  const forget = (event: StorageEvent) => {
    if ((event.key === BOOT_COPY_KEY || event.key === null) && event.newValue === null) {
      owner = null;
    }
  };
  window.addEventListener('storage', forget);
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      isKept(event.query.queryKey)
    ) {
      write(queryClient, user);
    }
  });
  return () => {
    window.removeEventListener('storage', forget);
    unsubscribe();
  };
}
