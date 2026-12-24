import { useEffect, useMemo } from 'react';
import type { TSkillSummary } from 'librechat-data-provider';
import { useGetStartupConfig, useSkillsInfiniteQuery } from '~/data-provider';
import { useLibraryState } from './api';
import { originOf, originRank, personOf, reachOf } from './model';
import type { LibrarySkill, Origin, Reach } from './model';

export type SkillRow = {
  skill: TSkillSummary;
  origin: Origin;
  reach: Reach;
  /** The library's word on a skill of the person's own (its dates and audience); undefined for the product's and the team's. */
  entry: LibrarySkill | undefined;
};

/**
 * Every skill the person's head lists, with where it comes from and who gets it, in the order of the Skill page: yours first, then your agents',
 * learned, external, the team's and the product's. The tabs and the destination select work over the whole list, so every page of it is read.
 */
export function useSkillRows(search: string) {
  const list = useSkillsInfiniteQuery({ search: search || undefined, limit: 50 });
  const { state, library } = useLibraryState();
  const unreachable = state === 'unreachable';
  const { data: config } = useGetStartupConfig();
  /* The rules entry is drawn on the first frame where the installation has the skills service, and never where it has not. */
  const showRules = state === 'loading' ? config?.teamSkillsEnabled === true : state !== 'off';
  const pages = useMemo(() => list.data?.pages ?? [], [list.data]);
  const lastPage = pages[pages.length - 1];
  const hasMore = lastPage?.has_more === true && Boolean(lastPage.after);
  const { fetchNextPage, isFetchingNextPage } = list;
  useEffect(() => {
    if (hasMore && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [hasMore, isFetchingNextPage, fetchNextPage]);

  const entries = useMemo(
    () => new Map((library.data?.skills ?? []).map((entry) => [entry.name, entry])),
    [library.data],
  );
  const rows = useMemo<SkillRow[]>(
    () =>
      pages
        .flatMap((page) => page.skills)
        .map((skill) => {
          const entry = personOf(skill) !== undefined ? entries.get(skill.name) : undefined;
          return { skill, origin: originOf(skill, entry), reach: reachOf(skill, entry), entry };
        })
        .sort((a, b) => (unreachable ? 0 : originRank(a.origin) - originRank(b.origin))),
    [pages, entries, unreachable],
  );

  return {
    rows,
    state,
    showRules,
    library,
    unreachable,
    isLoading: list.isLoading,
    isError: list.isError,
    /** Pages are still being read: the counts of the tabs may grow. */
    isReading: hasMore || isFetchingNextPage,
  };
}
