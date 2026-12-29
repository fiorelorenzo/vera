import useIsPerson from '~/utils/person';
import GuideHelp from '~/components/Guide/GuideHelp';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Brain, PanelLeftOpen, Search, SlidersHorizontal } from 'lucide-react';
import { Button, Input, useMediaQuery } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import { useRecoilValue } from 'recoil';
import {
  DETAIL_DOCKED_QUERY,
  PAGE_FRAME_FULL,
  PageShell,
  PageSidePanel,
  PageTabs,
  pageTabPanelId,
  usePagePhone,
} from '~/components/PageShell';
import type { PageTab } from '~/components/PageShell';
import { Loading } from '~/components/Loading';
import MapSearch from '../MemoryMap/MapSearch';
import type { FlyTarget } from '../MemoryMap/MapSearch';
import MemoryMapView from '../MemoryMap/MemoryMapView';
import type { MapFly } from '../MemoryMap/MemoryMapView';
import { useMemoryBrowser, useMemoryRemoval, useMemoryTags, windowStart } from './useMemoryBrowser';
import { RemoveMemoryDialog, UndoBar } from './MemoryRemoval';
import { MaintenanceTab } from './MaintenanceTab';
import { columnHiddenAtom } from './columnHidden';
import { useMemoryQuestions } from './useMaintenance';
import { MemoryColumn } from './MemoryColumn';
import { MemoryCards } from './MemoryCards';
import { MemoryPause } from './MemoryPause';
import { PROJECT_TAG, withLabel } from './tags';
import type { MemoryArchive, MemoryItem, MemoryType, MemoryWindow } from './types';
import type { TranslationKeys } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn, formatNumber } from '~/utils';
import store from '~/store';

const SEARCH_DEBOUNCE_MS = 300;

/** The route answers a code, never a text: `MEMORY_NOT_CONFIGURED` is the one the page words itself. */
function errorCode(error: unknown): string | undefined {
  return (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
}

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

type MemoryView = 'map' | 'list' | 'maintenance';

/** The number of filters on, on the control that brings them into sight. */
function FilterCount({ n }: { n: number }) {
  return (
    <span
      data-testid="memory-filters-on"
      className="bg-surface-active-alt ms-2 inline-flex min-w-5 items-center justify-center rounded-md px-1 text-xs font-semibold tabular-nums"
    >
      {n}
    </span>
  );
}

export default function MemoryBrowserView() {
  const localize = useLocalize();
  const phone = usePagePhone();
  /** From 1024px the column stands beside the view; under it, it is the Filters sheet. */
  const wide = useMediaQuery(DETAIL_DOCKED_QUERY);
  const lang = useRecoilValue(store.lang);
  const [params, setParams] = useSearchParams();
  const { data: startupConfig } = useGetStartupConfig();
  const [columnHidden, setColumnHidden] = useAtom(columnHiddenAtom);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [archive, setArchive] = useState<MemoryArchive>('mine');
  const [project, setProject] = useState<string | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  const [type, setType] = useState<MemoryType | null>(null);
  const [range, setRange] = useState<MemoryWindow>('all');
  /** The memory the confirmation is about, and the one just removed (Annulla). Ids removed stay out of the list until a restore. */
  const [asking, setAsking] = useState<MemoryItem | null>(null);
  const [justRemoved, setJustRemoved] = useState<string | null>(null);
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [fly, setFly] = useState<MapFly | null>(null);
  /**
   * The map is the personal archive's first view on a desktop; a phone opens on the list, which is what it does best (the 2026-12-01 memory map row).
   * The team archive has no catalogue of themes, so it is the list alone. The tab on show is kept in the address.
   */
  const asked = params.get('view');
  /* TENANT-ONLY: somebody only in a team has the list alone: no map, no questions and no pause are served to them. */
  const person = useIsPerson();
  const hasMap = archive === 'mine' && !person;
  const questions = useMemoryQuestions(archive);
  /** The Maintenance tab is there wherever the gate answers the questions: always for a person's own archive, the group's for administrators. */
  const hasMaintenance = !questions.unavailable;
  let view: MemoryView = 'list';
  if (asked === 'maintenance' && hasMaintenance) {
    view = 'maintenance';
  } else if (hasMap && (asked === 'map' || asked === 'list' ? asked === 'map' : !phone)) {
    view = 'map';
  }
  const chooseView = (next: MemoryView) =>
    setParams(
      (now) => {
        const out = new URLSearchParams(now);
        out.set('view', next);
        return out;
      },
      { replace: true },
    );
  const pick = (target: FlyTarget, byKeyboard: boolean) =>
    setFly({ ...target, nonce: Date.now(), byKeyboard });

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  /** What the list asks for: a memory carries every one of these. */
  const tags = useMemo(
    () => (project == null ? labels : [`${PROJECT_TAG}${project}`, ...labels]),
    [project, labels],
  );
  const {
    data,
    isLoading,
    isFetching,
    isPreviousData,
    isError,
    error,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    // The map filters what it has already downloaded: on it the list's query keeps the whole archive, and a filter asks nothing.
  } = useMemoryBrowser(
    view === 'map'
      ? { type: null, q: '', archive, tags: [], range: 'all' }
      : { type, q: view === 'list' ? q : '', archive, tags, range },
  );
  const { remove, restore } = useMemoryRemoval(archive);
  const { data: tagsPage } = useMemoryTags(archive);
  const hasGroup = startupConfig?.memoryGroupEnabled === true;
  const chooseArchive = (next: MemoryArchive) => {
    if (next !== archive) {
      setArchive(next);
      setProject(null);
      setLabels([]);
      setType(null);
      setRange('all');
      setAsking(null);
      setJustRemoved(null);
    }
  };
  const confirmRemoval = () => {
    if (asking == null) return;
    const { id } = asking;
    remove.mutate(id, {
      onSuccess: () => {
        setRemovedIds((now) => new Set(now).add(id));
        setJustRemoved(id);
        setAsking(null);
      },
    });
  };
  const undoRemoval = () => {
    if (justRemoved == null) return;
    const id = justRemoved;
    restore.mutate(id, {
      onSuccess: () => {
        setRemovedIds((now) => {
          const next = new Set(now);
          next.delete(id);
          return next;
        });
        setJustRemoved(null);
      },
    });
  };
  const endUndo = useCallback(() => setJustRemoved(null), []);
  const toggleLabel = (tag: string) => {
    setLabels((now) => withLabel(now, tag));
    /** The map holds no tags but the project's: a label is chosen on the list. */
    if (view === 'map') chooseView('list');
  };

  const first = data?.pages[0];
  /** The whole archive's count, kept from the last answer that no filter had narrowed. */
  const totals = useRef<Partial<Record<MemoryArchive, number>>>({});
  const narrowed = view !== 'map' && (tags.length > 0 || q !== '' || range !== 'all');
  if (first != null && !isPreviousData && !narrowed) {
    totals.current[archive] = first.counts.all;
  }
  /** A row can move between pages while the bank retains: one card per id. */
  const items = [
    ...new Map((data?.pages.flatMap((page) => page.items) ?? []).map((i) => [i.id, i])).values(),
  ].filter((one) => !removedIds.has(one.id));
  const filtered = type != null || q !== '' || tags.length > 0 || range !== 'all';
  /** How many filters are on, on the view on show: the search has its own field in sight, and the map takes no labels. */
  const filtersOn =
    Number(type != null) +
    Number(range !== 'all') +
    Number(project != null) +
    (view === 'map' ? 0 : labels.length);
  const more = useRef<HTMLButtonElement>(null);
  /** The next page loads by itself as the end of the list comes into view; the button stays for a browser that cannot say so. */
  useEffect(() => {
    const node = more.current;
    if (node == null || typeof IntersectionObserver === 'undefined') return undefined;
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) fetchNextPage();
    });
    watcher.observe(node);
    return () => watcher.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const nothingStored = first != null && first.counts.all === 0 && !filtered;
  let statusText = '';
  if (isFetching) {
    statusText = localize('com_memory_loading');
  } else if (items.length > 0) {
    statusText = localize(items.length === 1 ? 'com_memory_shown_one' : 'com_memory_shown_other', {
      count: items.length,
    });
  }
  const notConfigured = isError && errorCode(error) === 'MEMORY_NOT_CONFIGURED';
  /** A role without the memory section gets a 403: not a failure to retry, a section that is not theirs. */
  const forbidden = isError && errorStatus(error) === 403;
  let errorKey: TranslationKeys = 'com_memory_error';
  if (forbidden) {
    errorKey = 'com_memory_forbidden';
  } else if (notConfigured) {
    errorKey = 'com_memory_not_configured';
  }
  const clearFilters = () => {
    setType(null);
    setRange('all');
    setProject(null);
    setLabels([]);
    setSearch('');
    setQ('');
  };

  const listTab: PageTab<MemoryView> = { id: 'list', label: localize('com_memory_view_list') };
  const mapTab: PageTab<MemoryView> = { id: 'map', label: localize('com_memory_view_map') };
  /** The count is what waits for the person: the open questions, drawn once the gate has said how many. */
  const maintenanceTab: PageTab<MemoryView> = {
    id: 'maintenance',
    label: localize('com_memory_view_maintenance'),
    count: questions.openCount,
    countLabel: questions.openCount == null ? undefined : formatNumber(questions.openCount, lang),
  };
  /** Mappa first on a desktop, Elenco first on a phone: the tab that opens first is the one that comes first. The team archive has no map. */
  let contentTabs: PageTab<MemoryView>[] = [listTab];
  if (hasMap) {
    contentTabs = phone ? [listTab, mapTab] : [mapTab, listTab];
  }
  const viewTabs = hasMaintenance ? [...contentTabs, maintenanceTab] : contentTabs;
  const showTabs = hasMap || hasMaintenance;
  const tabs = showTabs ? (
    <PageTabs
      tabs={viewTabs}
      active={view}
      onChange={chooseView}
      label={localize('com_memory_view_label')}
      idPrefix="memory-view"
      className={
        wide
          ? 'mb-0 ml-3 flex-nowrap self-stretch border-b-0 [&>button]:h-full'
          : 'mb-0 shrink-0 px-2'
      }
    />
  ) : null;

  const searchField =
    view === 'map' ? (
      <MapSearch value={search} onChange={setSearch} onPick={pick} />
    ) : (
      /* The shared field's edge is all but invisible in dark: here it takes the selects' own. */
      <label className="[&_input]:border-border-medium! relative block min-w-0">
        <span className="sr-only">{localize('com_memory_search')}</span>
        <Search
          className="text-text-tertiary pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
          aria-hidden="true"
        />
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={localize('com_memory_search')}
          maxLength={100}
          className="h-11 rounded-lg pl-10"
        />
      </label>
    );

  const columnProps = {
    archive,
    type,
    onType: setType,
    range,
    onRange: setRange,
    project,
    onProject: setProject,
    tags: tagsPage?.tags ?? [],
    labels,
    onLabel: toggleLabel,
    labelsNote: view === 'map' ? localize('com_memory_other_labels_on_list') : undefined,
    total: totals.current[archive] ?? null,
  };

  const showColumn =
    wide && columnHidden ? (
      <Button
        type="button"
        variant="outline"
        className="h-11"
        data-testid="memory-column-show"
        onClick={() => setColumnHidden(false)}
      >
        <PanelLeftOpen className="me-2 size-4" aria-hidden="true" />
        {localize('com_memory_column_show')}
        {filtersOn > 0 ? <FilterCount n={filtersOn} /> : null}
      </Button>
    ) : null;

  const errorBlock = (
    <div
      role="alert"
      className="border-status-error-border bg-status-error-subtle text-status-error mt-4 flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
    >
      <p>{localize(errorKey)}</p>
      {notConfigured || forbidden ? null : (
        <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
          {localize('com_memory_retry')}
        </Button>
      )}
    </div>
  );

  let content: JSX.Element;
  if (view === 'map') {
    content = (
      <MemoryMapView
        type={type}
        project={project}
        removedIds={removedIds}
        fly={fly}
        windowFrom={windowStart(range, new Date())}
        corner={showColumn}
        onAsk={setAsking}
        onShowList={() => chooseView('list')}
        onFlown={() => setFly(null)}
      />
    );
  } else {
    content = (
      <div
        className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto"
        data-testid="memory-list"
      >
        <div className="flex min-h-full w-full max-w-[62rem] flex-col px-4 pt-4 pb-10 md:px-6">
          {showColumn ? <div>{showColumn}</div> : null}
          {first != null && first.retaining > 0 ? (
            <p
              data-testid="memory-retaining"
              className="border-border-light bg-surface-secondary text-text-secondary mt-4 rounded-xl border px-4 py-3 text-sm first:mt-0"
            >
              {localize(
                first.retaining === 1 ? 'com_memory_retaining_one' : 'com_memory_retaining_other',
                { count: first.retaining },
              )}
            </p>
          ) : null}

          {isLoading ? <Loading label={localize('com_memory_loading')} /> : null}

          {isError ? errorBlock : null}

          {nothingStored ? (
            <div className="bg-surface-secondary mt-4 flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
              <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
                <Brain className="h-7 w-7" aria-hidden="true" />
              </span>
              <h2 className="mt-4 text-base font-semibold text-balance">
                {localize('com_memory_empty_title')}
              </h2>
              <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
                {localize('com_memory_empty_body')}
              </p>
            </div>
          ) : null}

          {first != null && !nothingStored && items.length === 0 ? (
            <div className="bg-surface-secondary text-text-secondary mt-4 flex flex-col items-start gap-3 rounded-xl px-4 py-6 text-sm">
              <p>{localize('com_memory_no_match')}</p>
              <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
                {localize('com_memory_clear')}
              </Button>
            </div>
          ) : null}

          <p className="sr-only" role="status" data-testid="memory-status">
            {statusText}
          </p>
          {items.length > 0 ? (
            <div
              aria-busy={isFetching}
              className={
                isFetching && !isFetchingNextPage ? 'opacity-60 transition-opacity' : undefined
              }
            >
              <MemoryCards items={items} group={archive === 'group'} onRemove={setAsking} />
            </div>
          ) : null}

          {hasNextPage ? (
            <Button
              ref={more}
              type="button"
              variant="outline"
              className="mx-auto mt-8 shrink-0"
              onClick={() => fetchNextPage()}
              loading={isFetchingNextPage}
            >
              {isFetchingNextPage ? localize('com_memory_loading') : localize('com_memory_more')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  let body: JSX.Element;
  if (view === 'maintenance') {
    body = (
      <div className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto">
        <div className={cn(PAGE_FRAME_FULL, 'max-w-[78rem] pt-5 pb-10 md:pt-6')}>
          <MaintenanceTab archive={archive} questions={questions} />
        </div>
      </div>
    );
  } else if (forbidden || notConfigured) {
    body = <div className={PAGE_FRAME_FULL}>{errorBlock}</div>;
  } else if (wide) {
    body = (
      <div className="flex min-h-0 flex-1">
        {columnHidden ? null : (
          <aside
            aria-label={localize('com_memory_column_label')}
            className="border-border-light flex w-75 shrink-0 flex-col border-r"
          >
            <MemoryColumn
              {...columnProps}
              search={searchField}
              onHide={() => setColumnHidden(true)}
            />
          </aside>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{content}</div>
      </div>
    );
  } else {
    body = (
      <>
        <div className="border-border-light flex shrink-0 items-start gap-2 border-b px-4 py-2 md:px-6">
          <div className="min-w-0 flex-1">{searchField}</div>
          <Button
            type="button"
            variant="outline"
            className="h-11 shrink-0"
            aria-haspopup="dialog"
            data-testid="memory-filters-open"
            onClick={() => setSheetOpen(true)}
          >
            <SlidersHorizontal className="me-2 size-4" aria-hidden="true" />
            {localize('com_memory_filters')}
            {filtersOn > 0 ? <FilterCount n={filtersOn} /> : null}
          </Button>
        </div>
        {content}
        <PageSidePanel
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title={localize('com_memory_filters')}
          testId="memory-filters-sheet"
          footer={
            <>
              <Button type="button" variant="outline" className="min-h-11" onClick={clearFilters}>
                {localize('com_memory_clear')}
              </Button>
              <Button type="button" className="min-h-11" onClick={() => setSheetOpen(false)}>
                {localize('com_ui_done')}
              </Button>
            </>
          }
        >
          <div className="-mx-5 -my-4 flex h-[calc(100%+2rem)] flex-col md:-mx-6">
            <MemoryColumn {...columnProps} />
          </div>
        </PageSidePanel>
      </>
    );
  }

  return (
    <PageShell
      bleed
      fullWidth
      meta={wide ? tabs : null}
      actions={
        <>
          {/* The switch is the person's own: the group's bank, or one still shown while theirs loads, is not named beside it. */}
          {person ? null : (
            <MemoryPause bank={archive === 'mine' && !isPreviousData ? first?.bank : null} />
          )}
          {hasGroup ? (
            <select
              aria-label={localize('com_memory_archive_label')}
              data-testid="memory-archive"
              value={archive}
              onChange={(event) => chooseArchive(event.target.value as MemoryArchive)}
              className="border-border-medium bg-presentation text-text-primary focus-visible:ring-text-primary h-11 rounded-lg border ps-3 pe-8 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none md:h-10"
            >
              <option value="mine">{localize('com_memory_archive_mine')}</option>
              <option value="group">{localize('com_memory_archive_group')}</option>
            </select>
          ) : null}
          <GuideHelp place="memory" />
        </>
      }
      title={
        startupConfig?.appTitle
          ? localize('com_memory_title_named', { name: startupConfig.appTitle })
          : localize('com_memory_title')
      }
    >
      {wide ? null : tabs}
      <div
        role={showTabs ? 'tabpanel' : undefined}
        id={showTabs ? pageTabPanelId('memory-view', view) : undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        {body}
      </div>
      {asking != null ? (
        <RemoveMemoryDialog
          item={asking}
          archive={archive}
          busy={remove.isLoading}
          failed={remove.isError}
          onConfirm={confirmRemoval}
          onClose={() => {
            remove.reset();
            setAsking(null);
          }}
        />
      ) : null}
      {justRemoved != null ? (
        <UndoBar
          restoring={restore.isLoading}
          failed={restore.isError}
          onUndo={undoRemoval}
          onDone={endUndo}
        />
      ) : null}
    </PageShell>
  );
}
