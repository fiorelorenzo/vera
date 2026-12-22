import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Brain, Search } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { useSearchParams } from 'react-router-dom';
import { PageShell, PageTabs, pageTabPanelId, usePagePhone } from '~/components/PageShell';
import type { PageTab } from '~/components/PageShell';
import MapSearch from '../MemoryMap/MapSearch';
import type { FlyTarget } from '../MemoryMap/MapSearch';
import MemoryMapView from '../MemoryMap/MemoryMapView';
import type { MapFly } from '../MemoryMap/MemoryMapView';
import { MemoryCards, TYPE_LABEL_KEY } from './MemoryCards';
import type { TranslationKeys } from '~/hooks';
import { useMemoryBrowser, useMemoryRemoval, useMemoryTags, windowStart } from './useMemoryBrowser';
import { RemoveMemoryDialog, UndoBar } from './MemoryRemoval';
import { MaintenanceTab } from './MaintenanceTab';
import { MemoryPause } from './MemoryPause';
import { useMemoryQuestions } from './useMaintenance';
import { TagChips } from './TagChips';
import { MEMORY_TYPES, MEMORY_WINDOWS, WINDOW_KEY } from './types';
import type { MemoryArchive, MemoryItem, MemoryType, MemoryWindow } from './types';
import { useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { useRecoilValue } from 'recoil';
import { cn, formatNumber } from '~/utils';
import store from '~/store';

const SEARCH_DEBOUNCE_MS = 300;

const FILTER_KEY: Record<MemoryType | 'all', TranslationKeys> = {
  all: 'com_memory_filter_all',
  world: TYPE_LABEL_KEY.world,
  experience: TYPE_LABEL_KEY.experience,
  observation: TYPE_LABEL_KEY.observation,
};

/** The route answers a code, never a text: `MEMORY_NOT_CONFIGURED` is the one the page words itself. */
function errorCode(error: unknown): string | undefined {
  return (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
}

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

type MemoryView = 'map' | 'list' | 'maintenance';

export default function MemoryBrowserView() {
  const localize = useLocalize();
  const phone = usePagePhone();
  const lang = useRecoilValue(store.lang);
  const [params, setParams] = useSearchParams();
  const { data: startupConfig } = useGetStartupConfig();
  const [archive, setArchive] = useState<MemoryArchive>('mine');
  const [tags, setTags] = useState<string[]>([]);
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
  const questions = useMemoryQuestions(archive);
  /** The Maintenance tab is there wherever the gate answers the questions: always for a person's own archive, the group's for administrators. */
  const hasMaintenance = !questions.unavailable;
  let view: MemoryView = 'list';
  if (asked === 'maintenance' && hasMaintenance) {
    view = 'maintenance';
  } else if (
    archive === 'mine' &&
    (asked === 'map' || asked === 'list' ? asked === 'map' : !phone)
  ) {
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
  const pick = (target: FlyTarget) => setFly({ ...target, nonce: Date.now() });

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const {
    data,
    isLoading,
    isFetching,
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
  /** On a phone the map takes the screen: what only introduces the page is left out and the filters are one row. */
  const compact = phone && view === 'map';
  const { remove, restore } = useMemoryRemoval(archive);
  const { data: tagsPage } = useMemoryTags(archive);
  const hasGroup = startupConfig?.memoryGroupEnabled === true;
  const chooseArchive = (next: MemoryArchive) => {
    if (next !== archive) {
      setArchive(next);
      setTags([]);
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
  /** The tab pattern: the arrows (and Home and End) move between the two tabs, selecting and focusing the one reached. */
  const moveTab = (event: KeyboardEvent<HTMLButtonElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) {
      return;
    }
    event.preventDefault();
    const next: MemoryArchive =
      event.key === 'ArrowLeft' || event.key === 'Home' ? 'mine' : 'group';
    chooseArchive(next);
    const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]');
    tabs?.[next === 'mine' ? 0 : 1]?.focus();
  };
  const toggleTag = (tag: string) =>
    setTags((now) => (now.includes(tag) ? now.filter((one) => one !== tag) : [...now, tag]));

  const first = data?.pages[0];
  /** A row can move between pages while the bank retains: one card per id. */
  const items = [
    ...new Map((data?.pages.flatMap((page) => page.items) ?? []).map((i) => [i.id, i])).values(),
  ].filter((one) => !removedIds.has(one.id));
  const filtered = type != null || q !== '' || tags.length > 0 || range !== 'all';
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
    setTags([]);
    setSearch('');
    setQ('');
  };

  const listTab: PageTab<MemoryView> = {
    id: 'list',
    label: localize('com_memory_view_list'),
    count: first?.counts.all ?? null,
    countLabel: first == null ? undefined : formatNumber(first.counts.all, lang),
  };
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
  if (archive === 'mine') {
    contentTabs = phone ? [listTab, mapTab] : [mapTab, listTab];
  }
  const viewTabs = hasMaintenance ? [...contentTabs, maintenanceTab] : contentTabs;
  const showTabs = archive === 'mine' || hasMaintenance;

  /** Whose memory is shown: a switch at the head of the page, where the sheet puts it, so the tabs below it start the content. */
  const archiveSwitch = hasGroup ? (
    <div
      role="tablist"
      aria-label={localize('com_memory_archive_label')}
      className="border-border-medium inline-flex gap-0.5 rounded-lg border p-0.5"
    >
      {(['mine', 'group'] as const).map((name) => {
        const on = name === archive;
        return (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            data-testid={`memory-archive-${name}`}
            onClick={() => chooseArchive(name)}
            onKeyDown={(event) => moveTab(event)}
            className={cn(
              'duration-motion-fast h-10 rounded-md px-3 text-sm font-semibold transition-colors',
              'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
              on
                ? 'bg-surface-active-alt text-text-primary'
                : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary',
            )}
          >
            {localize(name === 'mine' ? 'com_memory_archive_mine' : 'com_memory_archive_group')}
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <PageShell
      width="wide"
      bodyClassName={view === 'map' ? 'pb-4 md:pb-6' : undefined}
      actions={archiveSwitch}
      title={
        startupConfig?.appTitle
          ? localize('com_memory_title_named', { name: startupConfig.appTitle })
          : localize('com_memory_title')
      }
    >
      {compact ? null : (
        <p className="text-text-secondary text-sm">{localize('com_memory_subtitle')}</p>
      )}
      {first?.bank && !compact ? (
        <p className="text-text-secondary mt-1 text-xs">
          {localize('com_memory_bank')} <code className="font-mono">{first.bank}</code>
        </p>
      ) : null}

      <MemoryPause />

      {showTabs ? (
        <div className="mt-5">
          <PageTabs
            tabs={viewTabs}
            active={view}
            onChange={chooseView}
            label={localize('com_memory_view_label')}
            idPrefix="memory-view"
          />
        </div>
      ) : null}

      <div
        role={showTabs ? 'tabpanel' : undefined}
        id={showTabs ? pageTabPanelId('memory-view', view) : undefined}
        className={cn('flex flex-col', view === 'map' && 'flex-1')}
      >
        {view === 'maintenance' ? (
          <MaintenanceTab archive={archive} questions={questions} />
        ) : (
          <>
            <div
              className={cn(
                'flex items-center gap-x-6 gap-y-3',
                compact ? '-mx-4 mt-2 shrink-0 gap-x-2 overflow-x-auto px-4 py-1' : 'flex-wrap',
                showTabs ? '' : 'mt-5',
              )}
            >
              {view === 'map' ? null : (
                <label className="relative w-full min-w-0 lg:w-72">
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
                    className="bg-surface-secondary h-11 rounded-xl pl-10"
                  />
                </label>
              )}
              <div className="contents">
                <div
                  role="group"
                  aria-label={localize('com_memory_filter_label')}
                  className={cn('flex gap-2', compact ? 'shrink-0' : 'flex-wrap')}
                >
                  {(['all', ...MEMORY_TYPES] as const).map((name) => {
                    const selected = (name === 'all' ? null : name) === type;
                    return (
                      <button
                        key={name}
                        type="button"
                        aria-pressed={selected}
                        data-testid={`memory-filter-${name}`}
                        onClick={() => setType(name === 'all' ? null : name)}
                        className={cn(
                          'text-text-primary inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-sm whitespace-nowrap transition-colors',
                          'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
                          selected
                            ? 'border-border-heavy bg-surface-active-alt'
                            : 'border-border-medium bg-presentation hover:bg-surface-hover',
                        )}
                      >
                        {localize(FILTER_KEY[name])}
                        <span className="font-semibold tabular-nums">
                          {first != null ? formatNumber(first.counts[name], lang) : '\u2013'}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div
                  role="group"
                  aria-label={localize('com_memory_window_label')}
                  className={cn('flex gap-2', compact ? 'shrink-0' : 'flex-wrap')}
                >
                  {MEMORY_WINDOWS.map((name) => {
                    const selected = name === range;
                    return (
                      <button
                        key={name}
                        type="button"
                        aria-pressed={selected}
                        data-testid={`memory-window-${name}`}
                        onClick={() => setRange(name)}
                        className={cn(
                          'text-text-primary duration-motion-fast inline-flex h-9 items-center rounded-lg border px-3 text-sm whitespace-nowrap transition-colors',
                          'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
                          selected
                            ? 'border-border-heavy bg-surface-active-alt'
                            : 'border-border-medium bg-presentation hover:bg-surface-hover',
                        )}
                      >
                        {localize(WINDOW_KEY[name])}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {view === 'map' ? (
              <div className={cn('flex flex-1 flex-col', compact ? 'mt-3' : 'mt-5')}>
                <MemoryMapView
                  type={type}
                  removedIds={removedIds}
                  fly={fly}
                  search={<MapSearch value={search} onChange={setSearch} onPick={pick} />}
                  windowFrom={windowStart(range, new Date())}
                  onAsk={setAsking}
                  onShowList={() => chooseView('list')}
                  onFlown={() => setFly(null)}
                />
              </div>
            ) : (
              <>
                {tagsPage != null ? (
                  <div className="mt-3">
                    <TagChips tags={tagsPage.tags} selected={tags} onToggle={toggleTag} />
                  </div>
                ) : null}

                {first != null && first.retaining > 0 ? (
                  <p
                    data-testid="memory-retaining"
                    className="border-border-light bg-surface-secondary text-text-secondary mt-4 rounded-xl border px-4 py-3 text-sm"
                  >
                    {localize(
                      first.retaining === 1
                        ? 'com_memory_retaining_one'
                        : 'com_memory_retaining_other',
                      { count: first.retaining },
                    )}
                  </p>
                ) : null}

                {isLoading ? <Loading label={localize('com_memory_loading')} /> : null}

                {isError ? (
                  <div
                    role="alert"
                    className="border-status-error-border bg-status-error-subtle text-status-error mt-5 flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
                  >
                    <p>{localize(errorKey)}</p>
                    {notConfigured || forbidden ? null : (
                      <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
                        {localize('com_memory_retry')}
                      </Button>
                    )}
                  </div>
                ) : null}

                {nothingStored ? (
                  <div className="bg-surface-secondary mt-5 flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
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
                  <div className="bg-surface-secondary text-text-secondary mt-5 flex flex-col items-start gap-3 rounded-xl px-4 py-6 text-sm">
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
                      isFetching && !isFetchingNextPage
                        ? 'opacity-60 transition-opacity'
                        : undefined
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
                    className="mx-auto mt-8"
                    onClick={() => fetchNextPage()}
                    loading={isFetchingNextPage}
                  >
                    {isFetchingNextPage
                      ? localize('com_memory_loading')
                      : localize('com_memory_more')}
                  </Button>
                ) : null}
              </>
            )}
          </>
        )}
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
