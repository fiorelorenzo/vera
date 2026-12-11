import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, apiBaseUrl, request } from 'librechat-data-provider';
import { errorStatus } from '~/components/TenantSettings/useTenantSettings';
import type { Voice } from '~/components/TenantSettings/labels';
import { connectionsUrl } from '~/components/Connections/useConnections';
import type {
  Audience,
  HistoryEntry,
  LibraryAnswer,
  NotesAnswer,
  Proposal,
  RulesAnswer,
} from './model';

/**
 * The calls of the Skills page into the person's library (`routes/tenantLibrary.js`, behind the session and the `skills` section).
 * Whose library it is is the session's, never a parameter. A library that is not enabled answers 404: the page then stays what it was,
 * a list of skills with no origin filter, no destinations and no rules.
 */
const url = (path = '') => `${apiBaseUrl()}/api/tenant/library${path}`;

export const LIBRARY_KEY = ['skills-library'] as const;
const SKILLS_KEY = [...LIBRARY_KEY, 'skills'] as const;

/** How the page says why a change was made. */
export const WHY = {
  audience: 'Chosen on the Skills page',
  undo: 'Undone on the Skills page',
  rules: 'Edited on the Skills page',
  approve: 'Applied on the Skills page',
  refuse: 'Refused on the Skills page',
} as const;

/** How often a library that did not answer is asked again, until it does. */
export const UNREACHABLE_RETRY_MS = 30_000;

/** The person's library with who gets each skill. A 404 means the library is not on in this installation; any other error is the service not answering. */
export function useLibrary(enabled = true) {
  return useQuery<LibraryAnswer>(SKILLS_KEY, () => request.get(url('/skills')), {
    enabled,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    refetchInterval: (_data, query) =>
      query.state.status === 'error' && errorStatus(query.state.error) !== 404
        ? UNREACHABLE_RETRY_MS
        : false,
  });
}

/**
 * What the page can say about the library: `on`, `off` (a 404: this installation keeps no library, the page is what it was) or
 * `unreachable` (anything else: the skills service did not answer, so nothing it knows is shown and nothing is guessed in its place).
 */
export type LibraryState = 'loading' | 'on' | 'off' | 'unreachable';

export function useLibraryState() {
  const library = useLibrary();
  let state: LibraryState = 'on';
  if (library.isLoading) {
    state = 'loading';
  } else if (library.isError) {
    state = errorStatus(library.error) === 404 ? 'off' : 'unreachable';
  }
  return { state, library };
}

/** The tenant's voices with the names the person reads (the Connections state's, the one place that has them); the ids alone when it does not answer. */
export function useVoiceLabels(enabled = true) {
  return useQuery<{ voices?: Voice[] }, unknown, Voice[]>(
    [...LIBRARY_KEY, 'voices'],
    () => request.get(connectionsUrl()),
    {
      enabled,
      retry: false,
      staleTime: 300_000,
      refetchOnWindowFocus: false,
      select: (state) => state.voices ?? [],
    },
  );
}

/** Commits of the library, newest first: every one, one skill's (`name`), one machine's (`machine`) or one text's (`file`: `rules/<file>.md`, `machines/<id>/notes.md`). */
export function useHistory(
  filter: { name?: string; machine?: string; file?: string; limit?: number },
  enabled = true,
) {
  const query = new URLSearchParams();
  for (const key of ['name', 'machine', 'file', 'limit'] as const) {
    if (filter[key] !== undefined) {
      query.set(key, String(filter[key]));
    }
  }
  const search = query.size > 0 ? `?${query.toString()}` : '';
  return useQuery<{ entries: HistoryEntry[] }>(
    [
      ...LIBRARY_KEY,
      'history',
      filter.name ?? null,
      filter.machine ?? null,
      filter.file ?? null,
      filter.limit ?? null,
    ],
    () => request.get(url(`/history${search}`)),
    { enabled, retry: false, staleTime: 5_000, refetchOnWindowFocus: false },
  );
}

/** In how many conversations of the person each skill was reached for over a window, from the skills service (LOR-1079). A skill never reached for is absent. */
export type SkillUsage = {
  days: number;
  since: string | null;
  skills: Array<{ name: string; conversations: number; uses: number; lastUsed: string | null }>;
};

/** The window the page counts over and names in its words ("negli ultimi 30 giorni"). */
export const USAGE_DAYS = 30;

/**
 * Conversations per skill name over the last `USAGE_DAYS`. While it is read, or when the service could not read it, the query has no data and the
 * page shows a dash: a count that was not read is never shown as zero.
 */
export function useSkillUsage(enabled = true) {
  return useQuery<SkillUsage, unknown, Map<string, number>>(
    [...LIBRARY_KEY, 'usage', USAGE_DAYS],
    () => request.get(url(`/usage?days=${USAGE_DAYS}`)),
    {
      enabled,
      retry: false,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      select: (usage) => new Map(usage.skills.map((skill) => [skill.name, skill.conversations])),
    },
  );
}

/** The proposals in one state, oldest first. */
export function useProposals(state: Proposal['state'], enabled = true) {
  return useQuery<{ proposals: Proposal[] }>(
    [...LIBRARY_KEY, 'proposals', state],
    () => request.get(url(`/proposals?state=${state}`)),
    { enabled, retry: false, staleTime: 15_000, refetchOnWindowFocus: false },
  );
}

export function useRules(enabled = true) {
  return useQuery<RulesAnswer>([...LIBRARY_KEY, 'rules'], () => request.get(url('/rules')), {
    enabled,
    retry: false,
    staleTime: 5_000,
    refetchOnWindowFocus: false,
  });
}

export function useNotes(machine: string, enabled = true) {
  return useQuery<NotesAnswer>(
    [...LIBRARY_KEY, 'notes', machine],
    () => request.get(url(`/machines/${machine}/notes`)),
    { enabled, retry: false, staleTime: 5_000, refetchOnWindowFocus: false },
  );
}

/** Writes the audience of one skill (only the parts given) and refreshes what shows it. The page shows the new audience at once and takes it back if the service refuses. */
export function useSetAudience() {
  const client = useQueryClient();
  return useMutation<
    unknown,
    unknown,
    { name: string; audience: Partial<Audience> },
    { previous: LibraryAnswer | undefined }
  >(
    ({ name, audience }) =>
      request.post(url(`/skills/${name}/audience`), { ...audience, why: WHY.audience }),
    {
      onMutate: async ({ name, audience }) => {
        await client.cancelQueries(SKILLS_KEY);
        const previous = client.getQueryData<LibraryAnswer>(SKILLS_KEY);
        if (previous) {
          client.setQueryData<LibraryAnswer>(SKILLS_KEY, {
            ...previous,
            skills: previous.skills.map((skill) =>
              skill.name === name
                ? { ...skill, audience: { ...skill.audience, ...audience } }
                : skill,
            ),
          });
        }
        return { previous };
      },
      onError: (_error, _vars, context) => {
        if (context?.previous) {
          client.setQueryData(SKILLS_KEY, context.previous);
        }
      },
      onSettled: () => client.invalidateQueries(LIBRARY_KEY),
    },
  );
}

/**
 * Undoes one commit of the library with a new commit, then reads again everything that shows it: the library, and the head's own skill
 * queries (the list, this skill by id, its files). When the undo took the skill away (it undid its creation) the skill's own queries are
 * forgotten instead and `onGone` says so, so the page can leave a skill that is no longer there.
 */
export function useUndo({
  skillId,
  name,
  onGone,
}: {
  skillId: string;
  name: string;
  onGone: () => void;
}) {
  const client = useQueryClient();
  return useMutation<unknown, unknown, string>(
    (commit) => request.post(url('/undo'), { commit, why: WHY.undo }),
    {
      onSuccess: async () => {
        await client.invalidateQueries(LIBRARY_KEY);
        const library = client.getQueryData<LibraryAnswer>(SKILLS_KEY);
        if (library !== undefined && !library.skills.some((skill) => skill.name === name)) {
          client.removeQueries([QueryKeys.skill, skillId]);
          client.removeQueries([QueryKeys.skillFiles, skillId]);
          client.removeQueries([QueryKeys.skillFileContent, skillId]);
          onGone();
        } else {
          void client.invalidateQueries([QueryKeys.skill, skillId]);
          void client.invalidateQueries([QueryKeys.skillFiles, skillId]);
          void client.invalidateQueries([QueryKeys.skillFileContent, skillId]);
        }
        await client.invalidateQueries([QueryKeys.skills]);
      },
    },
  );
}

/** Undoes one commit of the library from the changes feed, and reads again everything that shows the skills. */
export function useUndoCommit() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, string>(
    (commit) => request.post(url('/undo'), { commit, why: WHY.undo }),
    {
      onSuccess: async () => {
        await client.invalidateQueries(LIBRARY_KEY);
        await client.invalidateQueries([QueryKeys.skills]);
        await client.invalidateQueries([QueryKeys.skill]);
      },
    },
  );
}

/** The person's yes or no on a proposal; a yes is applied by the service in the same commit. */
export function useDecide() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, { id: string; decision: 'approve' | 'refuse' }>(
    ({ id, decision }) =>
      request.post(url(`/proposals/${id}`), {
        decision,
        why: decision === 'approve' ? WHY.approve : WHY.refuse,
      }),
    { onSettled: () => client.invalidateQueries(LIBRARY_KEY) },
  );
}

/** Saves one rules file (`profile`, `rules`, `writing`) or one machine's notes. */
export function useSaveText() {
  const client = useQueryClient();
  return useMutation<unknown, unknown, { path: string; text: string }>(
    ({ path, text }) => request.put(url(path), { text, why: WHY.rules }),
    { onSettled: () => client.invalidateQueries(LIBRARY_KEY) },
  );
}
