import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type {
  ArtifactAnswersResult,
  ArtifactSharePerson,
  ArtifactShareState,
  PublishedArtifactList,
  PublishedArtifactTicket,
} from './types';

/** Own cache keys, not `QueryKeys`: nothing else invalidates them. */
export const ARTIFACTS_QUERY_KEY = ['published-artifacts'] as const;
const TICKET_QUERY_KEY = ['published-artifact-ticket'] as const;
const SHARE_QUERY_KEY = ['published-artifact-share'] as const;
const PEOPLE_QUERY_KEY = ['published-artifact-people'] as const;
const LIST_REFRESH_MS = 60_000;

/** A server that failed may answer next time; a 400 or a 404 will not. */
const retryServerErrors = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/** The open artifacts, newest first. Polled, because a new one is published while the page is open. */
export function usePublishedArtifacts(enabled = true) {
  return useQuery<PublishedArtifactList>({
    queryKey: ARTIFACTS_QUERY_KEY,
    queryFn: () => request.get<PublishedArtifactList>(`${apiBaseUrl()}/api/artifacts/items`),
    enabled,
    staleTime: 15_000,
    refetchInterval: LIST_REFRESH_MS,
    retry: retryServerErrors,
  });
}

/** A ticket is renewed this long before it stops opening the artifact (the route gives one an hour). */
export const TICKET_RENEW_BEFORE_MS = 10 * 60 * 1000;
const TICKET_MIN_REFRESH_MS = 60 * 1000;

/**
 * When to ask for a new ticket: shortly before this one expires, never sooner than a minute from now. Pure, so a test
 * fixes the clock. Renewing gives the frame a new address and so reloads it; the alternative is an artifact whose
 * images and scripts stop loading once the hour is up.
 */
export function ticketRefreshDelay(
  expiresAt: number | undefined,
  now: number = Date.now(),
): number | false {
  if (expiresAt == null) {
    return false;
  }
  return Math.max(TICKET_MIN_REFRESH_MS, expiresAt - TICKET_RENEW_BEFORE_MS - now);
}

/**
 * The signed ticket that opens one artifact. The artifact is shown in a frame, which cannot send the session's token,
 * so the route is asked here, with the session, and the frame is given the path it answers. Not kept across visits:
 * a ticket is short-lived, and a fresh one costs one small request.
 */
export function usePublishedArtifactTicket(slug: string | undefined) {
  const queryClient = useQueryClient();
  return useQuery<PublishedArtifactTicket>({
    queryKey: [...TICKET_QUERY_KEY, slug],
    queryFn: () =>
      request.get<PublishedArtifactTicket>(
        `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug ?? '')}/ticket`,
      ),
    enabled: slug != null && slug !== '',
    cacheTime: 0,
    staleTime: 0,
    /** A visit mints its own ticket (no cache), and the one held is renewed before it expires. */
    refetchInterval: (data) => ticketRefreshDelay(data?.ticketExpiresAt),
    refetchOnWindowFocus: false,
    retry: retryServerErrors,
    /**
     * Asking for the ticket is how an artifact is opened, and the route marks it seen at the artifacts service when it
     * answers: the list is read again so its "new" badge goes without waiting for the next poll.
     */
    onSuccess: () => {
      queryClient.invalidateQueries(ARTIFACTS_QUERY_KEY);
    },
  });
}

/**
 * The person's answers to an artifact's questions, and another go at posting them into the conversation. Both
 * answer with the artifact as the page shows it plus how the post went, which replaces what the ticket query holds (the
 * frame keeps its address: the ticket itself is not asked for again) and has the list read again for its count.
 */
export function useArtifactAnswers(slug: string, locale: string) {
  const queryClient = useQueryClient();
  const root = `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}`;
  const applied = ({ delivery: _delivery, ...artifact }: ArtifactAnswersResult) => {
    queryClient.setQueryData<PublishedArtifactTicket | undefined>(
      [...TICKET_QUERY_KEY, slug],
      (held) => (held == null ? held : { ...held, ...artifact }),
    );
    queryClient.invalidateQueries(ARTIFACTS_QUERY_KEY);
  };
  const answer = useMutation<ArtifactAnswersResult, unknown, Record<string, string>>({
    mutationFn: (answers) =>
      request.post(`${root}/answers`, { answers, locale }) as Promise<ArtifactAnswersResult>,
    onSuccess: applied,
  });
  const resend = useMutation<ArtifactAnswersResult, unknown, void>({
    mutationFn: () =>
      request.post(`${root}/postback`, { locale }) as Promise<ArtifactAnswersResult>,
    onSuccess: applied,
  });
  return { answer, resend };
}

/**
 * Who an artifact is shared with, by name, read while its owner looks at it and again when the panel opens or the window
 * is looked at again, never kept: the share can change from another tab, and the button must say what the server holds.
 */
export function useArtifactShare(slug: string, enabled: boolean) {
  return useQuery<ArtifactShareState>({
    queryKey: [...SHARE_QUERY_KEY, slug],
    queryFn: () =>
      request.get<ArtifactShareState>(
        `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/share`,
      ),
    enabled,
    cacheTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    retry: retryServerErrors,
  });
}

/**
 * Replaces who the artifact is shared with (`everyone`, and the people by account id). The server answers the new state, which
 * replaces what the dialog holds, and what the viewer and the list hold of the artifact is brought in line without asking for a new
 * ticket (the frame keeps its address).
 */
export function useShareArtifact(slug: string) {
  const queryClient = useQueryClient();
  return useMutation<
    ArtifactShareState,
    unknown,
    /* `teams`: those that keep it; omitted they all do. */
    { everyone: boolean; users: string[]; teams?: string[] }
  >({
    mutationFn: (next) =>
      request.post(
        `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/share`,
        next,
      ) as Promise<ArtifactShareState>,
    onSuccess: (state) => {
      queryClient.setQueryData<ArtifactShareState>([...SHARE_QUERY_KEY, slug], state);
      queryClient.setQueryData<PublishedArtifactTicket | undefined>(
        [...TICKET_QUERY_KEY, slug],
        (held) =>
          held == null
            ? held
            : {
                ...held,
                share: { everyone: state.everyone, users: state.people.map((p) => p.id) },
              },
      );
      queryClient.invalidateQueries(ARTIFACTS_QUERY_KEY);
    },
  });
}

/**
 * Deletes the artifact for good (the owner's alone, the server refuses anyone else). What the page holds of it is dropped
 * and the list is read again, so it is gone from both.
 */
export function useDeleteArtifact(slug: string) {
  const queryClient = useQueryClient();
  return useMutation<{ closed: boolean }, unknown, void>({
    mutationFn: () =>
      request.post(
        `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/close`,
        {},
      ) as Promise<{ closed: boolean }>,
    onSuccess: () => {
      queryClient.removeQueries([...TICKET_QUERY_KEY, slug]);
      queryClient.invalidateQueries(ARTIFACTS_QUERY_KEY);
    },
  });
}

type PublicLink = Pick<ArtifactShareState, 'publicPath' | 'publicExpiresAt' | 'artifactExpiresAt'>;

/**
 * Turns the public view-only link on or off, renews it or removes its end. The server answers where it opens (`null` once off), which is folded into the
 * share the dialog holds and into the artifact the viewer holds, so the viewer's "public" mark follows without a new ticket.
 */
export function usePublicLink(slug: string) {
  const queryClient = useQueryClient();
  return useMutation<PublicLink, unknown, { enabled: boolean; expires?: boolean }>({
    mutationFn: (body) =>
      request.post(
        `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/public`,
        body,
      ) as Promise<PublicLink>,
    onSuccess: (link) => {
      queryClient.setQueryData<ArtifactShareState | undefined>(
        [...SHARE_QUERY_KEY, slug],
        (held) => (held == null ? held : { ...held, ...link }),
      );
      const { publicPath } = link;
      queryClient.setQueryData<PublishedArtifactTicket | undefined>(
        [...TICKET_QUERY_KEY, slug],
        (held) => (held == null ? held : { ...held, public: publicPath != null }),
      );
    },
  });
}

/** The people of the installation whose name or address matches `query` (two characters at least), for the owner to pick from. */
export function useArtifactPeople(slug: string, query: string) {
  return useQuery<ArtifactSharePerson[]>({
    queryKey: [...PEOPLE_QUERY_KEY, slug, query],
    queryFn: async () =>
      (
        await request.get<{ people: ArtifactSharePerson[] }>(
          `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/people?q=${encodeURIComponent(query)}`,
        )
      ).people,
    enabled: query.trim().length >= 2,
    staleTime: 30_000,
    retry: retryServerErrors,
  });
}

/** What the nav shows next to the entry. Zero (and nothing shown) until the list is read. */
export function useOpenArtifactsCount(enabled: boolean): number {
  const { data } = usePublishedArtifacts(enabled);
  return data?.count ?? 0;
}
