import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** What the head knows of a person besides their address: the name they gave and the picture they set (`GET /api/tenant/people/profiles`). */
export type PersonProfile = { name: string | null; avatar: string | null };
export type PeopleProfiles = Record<string, PersonProfile>;

const base = () => `${apiBaseUrl()}/api/tenant/people`;

/**
 * The people's names and avatars, by lowercase email, for whoever holds `settings.read` (the Browsers, Machines and Skills areas and People and
 * roles show a person by their avatar when they set one, else by their initials). The answer is decoration: while it is loading, or when the head
 * refuses it, every person is drawn by their initials and nothing else changes, so a failure is never shown.
 */
export const usePeopleProfiles = (enabled: boolean): PeopleProfiles => {
  const query = useQuery<{ people: PeopleProfiles }>(
    ['tenant-people', 'profiles'],
    () => request.get(`${base()}/profiles`),
    { enabled, staleTime: 60_000, retry: false },
  );
  return query.data?.people ?? {};
};

/** The memories each person's own archive holds, by lowercase email: a count and never a memory; `null` where it could not be read. */
export type MemoryCounts = { available: boolean; counts: Record<string, number | null> };

/** For People and roles (`users.manage`). Not asked of anyone else, and an unreadable answer is an area that shows no counts. */
export const useMemoryCounts = (enabled: boolean): MemoryCounts | undefined =>
  useQuery<MemoryCounts>(
    ['tenant-people', 'memory-counts'],
    () => request.get(`${base()}/memory-counts`),
    { enabled, staleTime: 60_000, retry: false },
  ).data;
