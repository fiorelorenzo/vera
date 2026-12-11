import { useState, useMemo, useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation, useParams } from 'react-router-dom';
import type { TSkillListResponse } from 'librechat-data-provider';
import { useLocalize, useDebounce, useNavScrolling } from '~/hooks';
import { PanelContent, ListLoading } from '~/components/ui';
import { useSkillsInfiniteQuery } from '~/data-provider';
import SkillListPanel from '../lists/SkillList';
import FilterSkills from './FilterSkills';
import { cn } from '~/utils';
import store from '~/store';
// TENANT-ONLY (LOR-924): everything that reaches the person, by origin and by destination, and the pinned always-on rules.
import { Chips } from '../library/Chips';
import { PinnedRules } from '../library/PinnedRules';
import { useDirectory } from '../library/directory';
import { LibraryNotice } from '../library/LibraryNotice';
import { useLibraryState, useProposals } from '../library/api';
import {
  ORIGINS,
  RULES_PATH,
  originOf,
  originRank,
  personOf,
  reachOf,
  reaches,
} from '../library/model';
import type { Destination, OriginFilter } from '../library/model';

/** A first page that fills a tall panel, so opening it does not immediately fetch a second one to fill the gap. */
const PAGE_SIZE = 50;

interface SkillsSidePanelProps {
  className?: string;
}

/**
 * Skills sidebar panel.
 * Header: filter input + create menu, matching the other side panels.
 */

export default function SkillsSidePanel({ className }: SkillsSidePanelProps) {
  const localize = useLocalize();
  const { skillId: activeSkillId } = useParams();
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 250);

  const listQuery = useSkillsInfiniteQuery({
    search: debouncedSearch || undefined,
    limit: PAGE_SIZE,
  });

  const pages = useMemo(() => listQuery.data?.pages ?? [], [listQuery.data]);
  const loaded = useMemo(() => pages.flatMap((page) => page.skills), [pages]);
  const [chosenOrigin, setOrigin] = useState<OriginFilter>('all');
  const [chosenDestination, setDestination] = useState<Destination>('everywhere');
  const location = useLocation();
  const { state, library } = useLibraryState();
  const unreachable = state === 'unreachable';
  // With no answer from the skills service there is nothing to filter on: the filters are off and show everything.
  const origin = unreachable ? 'all' : chosenOrigin;
  const destination = unreachable ? 'everywhere' : chosenDestination;
  const directory = useDirectory();
  const proposals = useProposals('open', library.isSuccess);
  // The library's word on each skill of the person's own: its origin and who gets it.
  const entries = useMemo(
    () => new Map((library.data?.skills ?? []).map((entry) => [entry.name, entry])),
    [library.data],
  );
  const filtering = origin !== 'all' || destination !== 'everywhere';
  // Yours first, then your agents', learned, external, the team's and the product's; the order inside each stays.
  const rows = useMemo(
    () =>
      loaded
        .map((skill) => {
          const entry = personOf(skill) !== undefined ? entries.get(skill.name) : undefined;
          return { skill, origin: originOf(skill, entry), reach: reachOf(skill, entry) };
        })
        .filter((row) => origin === 'all' || row.origin.key === origin)
        .filter((row) => reaches(row.reach, destination))
        .sort((a, b) => (unreachable ? 0 : originRank(a.origin) - originRank(b.origin))),
    [loaded, entries, origin, destination, unreachable],
  );

  const lastPage = pages[pages.length - 1];
  const nextCursor = lastPage?.has_more === true ? lastPage.after : null;

  // A filter works over the loaded rows, so it keeps loading pages until the list is whole.
  const { fetchNextPage, isFetchingNextPage } = listQuery;
  useEffect(() => {
    if (filtering && nextCursor != null && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [filtering, nextCursor, isFetchingNextPage, fetchNextPage]);

  /** A collapsed sidebar keeps this panel mounted, so stop draining pages into it */
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);

  const { containerRef } = useNavScrolling<TSkillListResponse>({
    nextCursor,
    isFetchingNext: listQuery.isFetchingNextPage,
    fetchNextPage: listQuery.fetchNextPage,
    enabled: sidebarExpanded,
  });

  const emptyText = filtering ? localize('com_skills_filter_none') : undefined;

  return (
    <div
      className={cn(
        'border-border-light flex h-full w-full flex-col overflow-hidden border-e pt-2',
        className,
      )}
    >
      <FilterSkills searchTerm={searchTerm} onSearchChange={(e) => setSearchTerm(e.target.value)} />
      <div className="flex shrink-0 flex-col gap-1.5 px-3 pb-2">
        <Chips
          label={localize('com_skills_filter_origin_label')}
          value={origin}
          onChange={setOrigin}
          disabled={unreachable}
          options={[
            { value: 'all', label: localize('com_skills_filter_origin_all') },
            ...ORIGINS.map((key) => ({
              value: key,
              label: localize(`com_skills_filter_origin_${key}` as const),
            })),
          ]}
        />
        <Chips
          label={localize('com_skills_filter_dest_label')}
          value={destination}
          onChange={setDestination}
          disabled={unreachable}
          options={[
            { value: 'everywhere', label: localize('com_skills_filter_dest_everywhere') },
            { value: 'voices', label: localize('com_skills_filter_dest_voices') },
            { value: 'agents', label: localize('com_skills_filter_dest_agents') },
            ...directory.machines.map((machine) => ({
              value: `machine:${machine.id}` as const,
              label: machine.name,
            })),
          ]}
        />
      </div>
      {library.isSuccess || unreachable ? (
        <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
          {unreachable ? (
            <LibraryNotice onRetry={() => void library.refetch()} busy={library.isFetching} />
          ) : null}
          <PinnedRules
            active={location.pathname === RULES_PATH}
            proposals={proposals.data?.proposals.length ?? 0}
            unreachable={unreachable}
          />
        </div>
      ) : null}

      {/* Only the list scrolls */}
      <PanelContent ref={containerRef} isLoading={listQuery.isLoading} className="px-3 pb-3">
        <SkillListPanel rows={rows} activeSkillId={activeSkillId} emptyText={emptyText} />
        {/* Appending the next page, so the loaded rows stay put */}
        {listQuery.isFetchingNextPage && <ListLoading />}
      </PanelContent>
    </div>
  );
}
