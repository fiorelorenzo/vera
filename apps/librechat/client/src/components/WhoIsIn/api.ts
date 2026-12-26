/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Who is in".
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type {
  ApiKey,
  AppAccess,
  Artifact,
  ChatLink,
  Entry,
  EntryKind,
  Guest,
  MachineRecord,
  OutsideFunction,
  Sources,
  Memories,
} from './model';
import { entriesOf, isOpen } from './model';

const url = (path: string) => `${apiBaseUrl()}/api${path}`;
const KEY = 'whoIsIn';
/** The most pages of shared chats read: beyond it the list says it is incomplete rather than hide the rest. */
const MAX_LINK_PAGES = 20;

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** A route that is not there on this installation has nothing of the person's: any other answer, a refusal included, is a failure. */
async function unlessNotTheirs<T>(read: () => Promise<T>, none: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (statusOf(error) === 404) {
      return none;
    }
    throw error;
  }
}

async function chatLinks(): Promise<ChatLink[]> {
  const found: ChatLink[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LINK_PAGES; page += 1) {
    const answer = await request.get<{
      links: ChatLink[];
      nextCursor?: string;
      hasNextPage?: boolean;
    }>(url(`/share?pageSize=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
    found.push(...answer.links);
    if (!answer.hasNextPage || !answer.nextCursor) {
      return found;
    }
    cursor = answer.nextCursor;
  }
  throw new Error('too many shared links to list');
}

const READERS: { [K in keyof Sources]-?: () => Promise<NonNullable<Sources[K]>> } = {
  apps: async () => (await request.get<{ apps: AppAccess[] }>(url('/tenant/outside/apps'))).apps,
  keys: async () => (await request.get<{ keys: ApiKey[] }>(url('/api-keys'))).keys,
  machines: async () =>
    (await request.get<{ machines: MachineRecord[] }>(url('/machines'))).machines,
  chats: chatLinks,
  artifacts: async () =>
    (await request.get<{ items: Artifact[] }>(url('/artifacts/public-links'))).items,
  guests: async () => (await request.get<{ guests: Guest[] }>(url('/tenant/guests'))).guests,
};

export type SourceName = keyof Sources;

type Listed = { sources: Sources; unread: SourceName[] };

/** Every kind read side by side; one that cannot be read is named in `unread`, never left out in silence. */
async function readAll(): Promise<Listed> {
  const names = Object.keys(READERS) as SourceName[];
  const settled = await Promise.allSettled(
    names.map((name) =>
      unlessNotTheirs(READERS[name] as () => Promise<unknown[]>, [] as unknown[]),
    ),
  );
  const sources: Record<string, unknown[]> = {};
  const unread: SourceName[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      sources[names[index]] = result.value;
    } else {
      unread.push(names[index]);
    }
  });
  return { sources: sources as Sources, unread };
}

/** While the gate is still removing or putting back, the page asks again. */
const WORKING_MS = 3000;

export function useWhoIsIn() {
  return useQuery<Listed>([KEY, 'entries'], readAll, {
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (data) =>
      data?.sources.apps?.some((app) => app.memories?.working) ? WORKING_MS : false,
  });
}

/** The person's switches; `null` when their role lets no app in. */
export function useFunctions() {
  return useQuery<OutsideFunction[] | null>(
    [KEY, 'functions'],
    async () => {
      try {
        return (
          await request.get<{ functions: OutsideFunction[] }>(url('/tenant/outside/functions'))
        ).functions;
      } catch (error) {
        if (statusOf(error) === 403) {
          return null;
        }
        throw error;
      }
    },
    { retry: false },
  );
}

export function useChooseLevel() {
  const client = useQueryClient();
  return useMutation(
    ({ id, level }: { id: string; level: string }) =>
      request.put(url('/tenant/outside/functions'), { levels: [{ id, level }] }) as Promise<{
        functions: OutsideFunction[];
      }>,
    { onSuccess: (answer) => client.setQueryData([KEY, 'functions'], answer.functions) },
  );
}

const CLOSE: Record<EntryKind, (id: string) => Promise<unknown>> = {
  app: (id) => request.delete(url(`/tenant/outside/apps/${encodeURIComponent(id)}`)),
  key: (id) => request.delete(url(`/api-keys/${encodeURIComponent(id)}`)),
  machine: (id) => request.delete(url(`/machines/${encodeURIComponent(id)}`)),
  chat: (id) => request.delete(url(`/share/${encodeURIComponent(id)}`)),
  page: (id) => request.delete(url(`/artifacts/items/${encodeURIComponent(id)}/public`)),
  guest: (id) => request.delete(url(`/tenant/guests/${encodeURIComponent(id)}`)),
};

/** Already gone is closed. */
const closeOne = async (entry: Entry): Promise<boolean> => {
  try {
    await CLOSE[entry.kind](entry.id);
    return true;
  } catch (error) {
    return statusOf(error) === 404;
  }
};

export type ClosedAll = {
  closed: Entry[];
  /** What was asked to close and did not, and what was found open afterwards. */
  failed: Entry[];
  /** Kinds that could not be read, so nothing says they are closed. */
  unread: SourceName[];
  /** The pairing codes and approved pairings were not cancelled. */
  pairingFailed: boolean;
  /** The one call that closes the apps failed. */
  appsFailed: boolean;
};

const same = (one: Entry) => (other: Entry) => other.kind === one.kind && other.id === one.id;

/**
 * Closes everything there is now, not what a list drawn earlier held: pairings first, so no machine arrives meanwhile, then the
 * lists read again, every app in one call (made even when none is listed) and the rest by their own routes, each once. A last read
 * names what is still or newly open.
 */
export async function closeEverything(): Promise<ClosedAll> {
  const pairingFailed = await request.delete(url('/machines/tickets')).then(
    () => false,
    (error) => statusOf(error) !== 404,
  );
  const before = await readAll();
  /* A key the access rules closed comes back if the feature is turned off: closing everything takes it too. */
  const targets = entriesOf(before.sources).filter(
    (each) => isOpen(each) || each.endedReason === 'rules' || each.endedReason === 'endless',
  );
  const rest = targets.filter((each) => each.kind !== 'app');
  const [appsFailed, restClosed] = await Promise.all([
    request.delete(url('/tenant/outside/apps')).then(
      () => false,
      (error) => statusOf(error) !== 404,
    ),
    Promise.all(rest.map(closeOne)),
  ]);
  const failed = [
    ...(appsFailed ? targets.filter((each) => each.kind === 'app') : []),
    ...rest.filter((_each, index) => !restClosed[index]),
  ];
  const after = await readAll();
  failed.push(
    ...entriesOf(after.sources)
      .filter(isOpen)
      .filter((each) => !failed.some(same(each))),
  );
  /* The apps closed in their one call need no list to be closed: only the last read of them matters. */
  const unread = new Set([
    ...before.unread.filter((name) => appsFailed || name !== 'apps'),
    ...after.unread,
  ]);
  return {
    closed: targets.filter((each) => !failed.some(same(each))),
    failed,
    unread: [...unread],
    pairingFailed,
    appsFailed,
  };
}

/** Removes what an app's access saved into the person's memory, or puts it back. */
export function useMemories() {
  const client = useQueryClient();
  return useMutation(
    ({ id, remove }: { id: string; remove: boolean }) =>
      request.post(url(`/tenant/outside/apps/${encodeURIComponent(id)}/memories`), {
        remove,
      }) as Promise<Memories>,
    { onSettled: () => client.invalidateQueries([KEY, 'entries']) },
  );
}

export function useCloseOne() {
  const client = useQueryClient();
  return useMutation(closeOne, { onSettled: () => client.invalidateQueries([KEY, 'entries']) });
}

export function useCloseAll() {
  const client = useQueryClient();
  return useMutation(closeEverything, {
    onSettled: () => client.invalidateQueries([KEY, 'entries']),
  });
}

/** Whether a link ends by itself: a chat's and a public page's each by their own route. */
export function useLinkExpiry() {
  const client = useQueryClient();
  return useMutation(
    ({ entry, expires }: { entry: Entry; expires: boolean }) =>
      (entry.kind === 'chat'
        ? request.put(url(`/share/${encodeURIComponent(entry.id)}/expiry`), { expires })
        : request.post(url(`/artifacts/items/${encodeURIComponent(entry.id)}/public`), {
            enabled: true,
            expires,
          })) as Promise<unknown>,
    { onSettled: () => client.invalidateQueries([KEY, 'entries']) },
  );
}
