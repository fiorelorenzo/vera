import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/**
 * The Skills area's calls (LOR-707): the head's proxy forwards each one to the skills service with the signed-in person's
 * identity. The service owns every rule (names, limits, the lint, who may write); the head draws what it answers.
 */
const KEY = ['tenant-team-skills'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/team-skills${path}`;
const named = (name: string) => `/${encodeURIComponent(name)}`;

export type TeamSkillLimits = {
  bodyChars: number;
  bodyLines: number;
  descriptionMin: number;
  descriptionMax: number;
  referenceChars: number;
  references: number;
  max: number;
};

export type TeamSkillSummary = {
  name: string;
  description: string;
  bodyChars: number;
  references: string[];
  createdAt: string | null;
  updatedAt: string | null;
  /** The person's coding agents get it too (LOR-923). */
  agents: boolean;
  /** The service could not read this skill: what it says, shown instead of the description. */
  error?: string;
};

export type TeamSkillsAnswer = {
  skills: TeamSkillSummary[];
  /** The person holds `settings.write`: the list is read-only for everyone else. */
  canWrite: boolean;
  limits: TeamSkillLimits;
};

export type TeamSkill = {
  name: string;
  description: string;
  body: string;
  references: Array<{ name: string; content: string }>;
  createdAt: string | null;
  updatedAt: string | null;
  agents: boolean;
};

export type TeamSkillChange = {
  ok: true;
  action: 'create' | 'update' | 'unchanged' | 'delete' | 'revert';
  name?: string;
  commit: string | null;
};

export type TeamSkillHistoryEntry = {
  commit: string;
  at: string;
  subject: string;
  /** A label such as `team:alice@example.com`. */
  actor: string | null;
  why: string | null;
  name: string | null;
};

/** One row of the catalog (LOR-727): any skill with where it comes from and who reads it. Personal skills are never rows. */
export type CatalogSkill = {
  name: string;
  description: string;
  origin: 'product' | 'team' | 'learned';
  /** The product tree (`shared`, `head`, `worker`) for a built-in skill, else null. */
  group: 'shared' | 'head' | 'worker' | null;
  voices: boolean;
  /** The voices a voice-only skill is limited to, when it is not all of them. */
  voiceNames: string[] | null;
  agents: boolean;
  bodyChars?: number;
  references?: string[];
  createdAt?: string | null;
  updatedAt?: string | null;
  /** The service could not read this skill: what it says, shown instead of the description. */
  error?: string;
};

/** An external skill source of one person (LOR-921): a public repository on github.com their library fetches skills from, read by `settings.read` as a status and a count. */
export type SkillSource = {
  id: string;
  /** `https://github.com/<owner>/<repo>`. */
  url: string;
  ref: string | null;
  /** Whose it is; null where the head no longer has the person. */
  owner: { email: string; name: string | null } | null;
  /** The last fetch: when it ran and whether it worked; null before the first one. */
  status: { state: 'ok' | 'failed'; at: string; okAt?: string; error?: string } | null;
  /** How many skills it put in the library (the count, never the names). */
  skills: number;
};

export type SkillsCatalog = {
  skills: CatalogSkill[];
  /** Every person's external sources; absent from a service that predates them. */
  sources?: SkillSource[];
  /** How many personal skills there are and how many people wrote them; null when the head's database could not be read. */
  personal: { skills: number; people: number } | null;
};

export type TeamSkillDraft = {
  name: string;
  description: string;
  body: string;
  /** Also for the person's coding agents; left out, the skill keeps what it has. */
  agents?: boolean;
  why?: string;
};

export const useTeamSkills = (enabled: boolean) =>
  useQuery<TeamSkillsAnswer>([...KEY, 'list'], () => request.get(url('')), {
    enabled,
    staleTime: 10_000,
    retry: false,
  });

/** Every skill with its origin and its readers (`settings.read`). */
export const useSkillsCatalog = (enabled: boolean) =>
  useQuery<SkillsCatalog>([...KEY, 'catalog'], () => request.get(url('/catalog')), {
    enabled,
    staleTime: 10_000,
    retry: false,
  });

/** One skill with its body, for the editor. Nothing is asked until a name is given. */
export const useTeamSkill = (name: string | null) =>
  useQuery<TeamSkill>([...KEY, 'one', name], () => request.get(url(named(name as string))), {
    enabled: name !== null,
    // The editor must show what the service holds now, not what it held when the list was drawn.
    staleTime: 0,
    cacheTime: 0,
    retry: false,
  });

/** The commits of the team's skills, newest first; one skill's when a name is given. */
export const useTeamSkillHistory = (enabled: boolean, name?: string, limit = 50) =>
  useQuery<{ entries: TeamSkillHistoryEntry[] }>(
    [...KEY, 'history', name ?? null, limit],
    () =>
      request.get(url(`/history?${name ? `name=${encodeURIComponent(name)}&` : ''}limit=${limit}`)),
    { enabled, staleTime: 5_000, retry: false },
  );

export function useSaveTeamSkill() {
  const client = useQueryClient();
  return useMutation<TeamSkillChange, unknown, TeamSkillDraft>(
    ({ name, description, body, why }) =>
      request.put(url(named(name)), { description, body, ...(why ? { why } : {}) }),
    { onSuccess: () => client.invalidateQueries(KEY) },
  );
}

export function useRemoveTeamSkill() {
  const client = useQueryClient();
  return useMutation<TeamSkillChange, unknown, string>((name) => request.delete(url(named(name))), {
    onSuccess: () => client.invalidateQueries(KEY),
  });
}

export function useUndoTeamSkill() {
  const client = useQueryClient();
  return useMutation<TeamSkillChange, unknown, string>(
    (commit) => request.post(url('/undo'), { commit }),
    { onSuccess: () => client.invalidateQueries(KEY) },
  );
}
