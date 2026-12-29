import useIsPerson from '~/utils/person';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { MemoryArchive, PauseStatus, QuestionAnswer, QuestionsPage } from './types';

/** Own cache keys, apart from the list's: an answer changes the lists too, a pause changes nothing on them. */
const QUESTIONS_KEY = ['memory-browser', 'questions'] as const;
const PAUSE_KEY = ['memory-browser', 'pause'] as const;
const QUESTIONS_PAGE = 25;
const BASE = `${apiBaseUrl()}/api/memory-browser`;

const codeOf = (error: unknown): string | undefined =>
  (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** A server that failed may answer next time; a 400, a 403 or a 404 will not. */
const retryFailed = (count: number, error: unknown) => {
  const status = statusOf(error);
  return count < 1 && (status === undefined || status >= 500);
};

/**
 * The open questions of one archive, a page at a time, and what the cleanup settled this week. The page asks for them whatever tab is on show,
 * since the Maintenance tab carries their count. `unavailable` is a deployment without the gate or, for the group archive, a person who is not an
 * administrator: the tab is not drawn then, and nothing is said about it.
 */
export function useMemoryQuestions(archive: MemoryArchive) {
  /* TENANT-ONLY: no question is served to somebody only in a team. */
  const enabled = !useIsPerson();
  const query = useInfiniteQuery<QuestionsPage>({
    queryKey: [...QUESTIONS_KEY, archive],
    enabled,
    queryFn: ({ pageParam }) =>
      request.get<QuestionsPage>(
        `${BASE}/questions?archive=${archive}&limit=${QUESTIONS_PAGE}&offset=${(pageParam as number | undefined) ?? 0}`,
      ),
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    staleTime: 15_000,
    retry: retryFailed,
  });
  const status = statusOf(query.error);
  const first = query.data?.pages[0];
  /** One card per id: a question can move between pages while others are answered. */
  const open = [
    ...new Map(
      (query.data?.pages.flatMap((page) => page.open) ?? []).map((q) => [q.id, q]),
    ).values(),
  ];
  return {
    query,
    open,
    openCount: first?.openCount ?? null,
    settled: first?.settled ?? [],
    settledCount: first?.settledCount ?? 0,
    dismissedCount: first?.dismissedCount ?? 0,
    unavailable: !enabled || (query.isError && (status === 403 || status === 404)),
  };
}

/** After an answer or an undo the questions and the memory lists are read again: the losing memory is gone from them and a confirmed one may be there. */
function useRefreshMemory() {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === 'memory-browser' && queryKey[1] !== 'cleanup' && queryKey[1] !== 'pause',
    });
}

/** The answer of the person to one question; the gate invalidates the memory that lost and stores the confirmed one. */
export function useAnswerQuestion(archive: MemoryArchive) {
  const refresh = useRefreshMemory();
  return useMutation<unknown, unknown, { id: string; answer: QuestionAnswer }>(
    ({ id, answer }) =>
      request.post(`${BASE}/questions/${encodeURIComponent(id)}/answer?archive=${archive}`, {
        answer,
      }),
    { onSuccess: refresh },
  );
}

/** Puts back what the cleanup put away by itself; the pair is a question again. */
export function useUndoSettlement(archive: MemoryArchive) {
  const refresh = useRefreshMemory();
  return useMutation<unknown, unknown, string>(
    (id) => request.post(`${BASE}/questions/${encodeURIComponent(id)}/undo?archive=${archive}`),
    { onSuccess: refresh },
  );
}

/**
 * The person's own memory switch. Turning it off stops every voice and tool of theirs reading or saving, at once and with no restart; a 404 means this
 * installation has no gate to pause at, and the switch is not drawn.
 */
export function useMemoryPause() {
  const queryClient = useQueryClient();
  const query = useQuery<PauseStatus>({
    queryKey: PAUSE_KEY,
    queryFn: () => request.get<PauseStatus>(`${BASE}/pause`),
    staleTime: 30_000,
    retry: retryFailed,
  });
  const change = useMutation<PauseStatus, unknown, boolean>(
    (paused) => request.put(`${BASE}/pause`, { paused }),
    { onSuccess: (data) => queryClient.setQueryData(PAUSE_KEY, data) },
  );
  return {
    query,
    change,
    notConfigured: codeOf(query.error) === 'MEMORY_QUESTIONS_NOT_CONFIGURED',
  };
}
