/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, "Who is in".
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
} from './model';

const url = (path: string) => `${apiBaseUrl()}/api${path}`;
const KEY = 'whoIsIn';
/** The most pages of shared chats read: beyond it the list says it is incomplete rather than hide the rest. */
const MAX_LINK_PAGES = 20;

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** A route the person is refused, or that is not there on this installation, has nothing of theirs: any other failure is one. */
async function unlessNotTheirs<T>(read: () => Promise<T>, none: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (statusOf(error) === 403 || statusOf(error) === 404) {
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
  artifacts: async () => (await request.get<{ items: Artifact[] }>(url('/artifacts/items'))).items,
  guests: async () => (await request.get<{ guests: Guest[] }>(url('/tenant/guests'))).guests,
};

export type SourceName = keyof Sources;

/** Every kind read side by side; one that cannot be read is named in `unread`, never left out in silence. */
export function useWhoIsIn() {
  return useQuery<{ sources: Sources; unread: SourceName[] }>(
    [KEY, 'entries'],
    async () => {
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
    },
    { retry: false, refetchOnWindowFocus: true },
  );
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
      request.put(url('/tenant/outside/functions'), { levels: { [id]: level } }) as Promise<{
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
  page: (id) =>
    request.post(url(`/artifacts/items/${encodeURIComponent(id)}/public`), { enabled: false }),
  guest: (id) => request.delete(url(`/tenant/guests/${encodeURIComponent(id)}`)),
};

/**
 * Closes every open entry given, each by its own route and only once: apps in one call, the rest one by one. Answers the ones that
 * could not be closed.
 */
export async function closeEntries(entries: Entry[]): Promise<Entry[]> {
  const apps = entries.filter((each) => each.kind === 'app');
  const rest = entries.filter((each) => each.kind !== 'app');
  const [bulk, ...singles] = await Promise.allSettled([
    apps.length > 0 ? request.delete(url('/tenant/outside/apps')) : Promise.resolve(),
    ...rest.map((each) => CLOSE[each.kind](each.id)),
  ]);
  return [
    ...(bulk.status === 'rejected' ? apps : []),
    /* Already gone is closed. */
    ...rest.filter((_each, index) => {
      const result = singles[index];
      return result.status === 'rejected' && statusOf(result.reason) !== 404;
    }),
  ];
}

export function useClose() {
  const client = useQueryClient();
  return useMutation(
    async (entries: Entry[]) => {
      if (entries.length !== 1) {
        return closeEntries(entries);
      }
      const [one] = entries;
      try {
        await CLOSE[one.kind](one.id);
        return [];
      } catch (error) {
        return statusOf(error) === 404 ? [] : entries;
      }
    },
    { onSettled: () => client.invalidateQueries([KEY, 'entries']) },
  );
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
