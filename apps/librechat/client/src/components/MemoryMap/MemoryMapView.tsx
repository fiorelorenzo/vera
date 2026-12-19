import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronRight, List, Map as MapIcon, Plus } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { Button, useMediaQuery } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { DetailPanel, usePagePhone } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import { formatNumber, formatWhen } from '~/utils/format';
import { cn } from '~/utils';
import store from '~/store';
import { TYPE_LABEL_KEY } from '../MemoryBrowser/MemoryCards';
import KindGlyph from './KindGlyph';
import { WINDOW_KEY } from '../MemoryBrowser/types';
import type { MemoryItem, MemoryType, MemoryWindow } from '../MemoryBrowser/types';
import MapCanvas from './MapCanvas';
import MapList from './MapList';
import { KIND_ORDER } from './shapes';
import MemoryDetailBody from './MemoryDetailBody';
import type { FlyTarget } from './MapSearch';
import {
  ENTITIES_FIRST,
  ENTITIES_MORE,
  GREY,
  MEMORIES_FIRST,
  MEMORIES_MORE,
  colourOfId,
  entitiesScene,
  memoriesScene,
  themesScene,
} from './scene';
import type { Scene, SceneNode, SceneText } from './scene';
import { NO_THEME, levelOf, themeLabel } from './types';
import type { EntityKind, MapPath, MapTheme, MemoryDetail } from './types';
import { useEntityMemories, useMapThemes, useThemeEntities } from './useMemoryMap';
import { counted } from './words';

export type MapFly = FlyTarget & { nonce: number };

/** The room the map takes, what is left of the screen under the page's header and tabs, never less than a phone's worth; a level that is loading keeps it, so the page does not jump. */
const CANVAS_FRAME =
  'h-[clamp(26rem,calc(100dvh-24rem),48rem)] rounded-xl border border-border-medium bg-surface-secondary';

const NO_THEME_PATH = { id: NO_THEME, name: null };
const ROOT: MapPath = { theme: null, entity: null };

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** Whether a theme was named inside the window: its first and last day against the window's first (it always runs to today). */
function activeSince(theme: MapTheme, from: string | undefined): boolean {
  return from === undefined || theme.lastSeen == null || theme.lastSeen.slice(0, 10) >= from;
}

/** What each kind of person or thing is called, in the legend, the tooltip and the list. */
export const KIND_KEY = {
  person: 'com_memory_map_kind_person',
  organisation: 'com_memory_map_kind_organisation',
  place: 'com_memory_map_kind_place',
  project: 'com_memory_map_kind_project',
  other: 'com_memory_map_other_kind',
} as const satisfies Record<EntityKind, string>;

const LEGEND_SHAPE = {
  world: <circle cx="7" cy="7" r="5" className="fill-text-primary" />,
  experience: <rect x="2" y="2" width="10" height="10" className="fill-text-primary" />,
  observation: (
    <circle
      cx="7"
      cy="7"
      r="4.2"
      className="fill-surface-primary stroke-text-primary"
      strokeWidth="2"
    />
  ),
} satisfies Record<MemoryType, JSX.Element>;

/**
 * The Mappa tab (the 2026-12-01 memory map row): the archive in three levels, each a click deeper, with the memory's detail in the page's
 * docked panel. On a phone, and for anyone who prefers it, the same three levels are a list one taps into.
 */
export default function MemoryMapView({
  range,
  type,
  removedIds,
  fly,
  search,
  windowFrom,
  onAsk,
}: {
  range: MemoryWindow;
  type: MemoryType | null;
  removedIds: ReadonlySet<string>;
  fly: MapFly | null;
  /** The search of the map, which sits in the map's own header, beside where the person is. */
  search: ReactNode;
  /** The first day of the window (`all` has none): themes with nothing named since are left out. */
  windowFrom: string | undefined;
  onAsk: (item: MemoryItem) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const phone = usePagePhone();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [path, setPath] = useState<MapPath>(ROOT);
  const [selected, setSelected] = useState<string | null>(null);
  const [asList, setAsList] = useState(false);
  const [direction, setDirection] = useState<'in' | 'out' | null>(null);
  const [reveal, setReveal] = useState<{ key: string; nonce: number } | null>(null);
  /** How many times "show more" was asked on this level: a theme's entities and an entity's memories open on a few and grow by a step each time. */
  const [more, setMore] = useState(0);
  const entityLimit = ENTITIES_FIRST + more * ENTITIES_MORE;
  const memoryLimit = MEMORIES_FIRST + more * MEMORIES_MORE;
  const pending = useRef<string | null>(null);
  const level = levelOf(path);
  const list = phone || asList;

  const themes = useMapThemes();
  const entities = useThemeEntities(path.theme?.id ?? null, range);
  const memories = useEntityMemories(path.entity?.id ?? null, range);

  const text: SceneText = useMemo(
    () => ({
      noTheme: localize('com_memory_map_no_theme'),
      otherTheme: localize('com_memory_map_other_theme'),
      themeDetail: (theme) =>
        `${counted(localize, 'com_memory_map_memories', theme.memories, lang)}, ${counted(localize, 'com_memory_map_entities', theme.entities, lang)}`,
      themeSub: (memories) => counted(localize, 'com_memory_map_memories', memories, lang),
      kindName: (kind) => localize(KIND_KEY[kind]),
      entityDetail: (mentions, kind) =>
        `${localize(KIND_KEY[kind])}, ${counted(localize, 'com_memory_map_memories', mentions, lang)}`,
      memoryDetail: (when, kind) =>
        [kind ? localize(TYPE_LABEL_KEY[kind]) : null, when ? formatWhen(when, lang) : null]
          .filter(Boolean)
          .join(', '),
    }),
    [localize, lang],
  );

  const colour =
    path.theme == null || path.theme.id === NO_THEME ? GREY : colourOfId(path.theme.id);
  const shownMemories = useMemo(
    () =>
      (memories.data?.items ?? []).filter(
        (item) => !removedIds.has(item.id) && (type == null || item.type === type),
      ),
    [memories.data, removedIds, type],
  );

  const scene: Scene | null = useMemo(() => {
    const place = !list;
    if (level === 'themes' && themes.data) {
      const answer = {
        ...themes.data,
        themes: themes.data.themes.filter((theme) => activeSince(theme, windowFrom)),
      };
      return themesScene(answer, text, place);
    }
    if (level === 'entities' && entities.data) {
      return entitiesScene(entities.data, colour, text, place, entityLimit);
    }
    if (level === 'memories' && path.entity && memories.data) {
      return memoriesScene(
        { ...path.entity, kind: memories.data.kind },
        shownMemories,
        colour,
        text,
        place,
        memoryLimit,
      );
    }
    return null;
  }, [
    level,
    themes.data,
    entities.data,
    memories.data,
    path.entity,
    shownMemories,
    colour,
    text,
    list,
    windowFrom,
    entityLimit,
    memoryLimit,
  ]);

  const go = useCallback((next: MapPath, way: 'in' | 'out') => {
    setDirection(way);
    setPath(next);
    setSelected(null);
    setMore(0);
  }, []);

  const open = useCallback(
    (node: SceneNode) => {
      if (node.kind === 'theme') {
        go(
          { theme: { id: node.id, name: node.id === NO_THEME ? null : node.label }, entity: null },
          'in',
        );
      } else if (node.kind === 'entity') {
        go({ theme: path.theme, entity: { id: node.id, name: node.label } }, 'in');
      } else if (node.kind === 'memory') {
        setSelected(node.id);
      }
    },
    [go, path.theme],
  );

  const up = useCallback(() => {
    if (path.entity != null) go({ theme: path.theme, entity: null }, 'out');
    else if (path.theme != null) go(ROOT, 'out');
  }, [go, path]);

  /** A search result: the map goes to the level that shows it, and a memory opens its detail. */
  useEffect(() => {
    if (fly == null) return;
    setDirection('in');
    setSelected(null);
    setMore(0);
    if (fly.kind === 'theme') {
      setPath({ theme: fly.theme, entity: null });
    } else if (fly.kind === 'entity') {
      setPath({ theme: fly.theme ?? NO_THEME_PATH, entity: fly.entity });
    } else {
      setPath({ theme: fly.theme ?? NO_THEME_PATH, entity: fly.entity });
      setSelected(fly.memoryId);
      pending.current = `memory:${fly.memoryId}`;
    }
    // A result is picked once per `nonce`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fly?.nonce]);

  /** A memory the map was sent to is brought to the middle once its level has drawn. */
  useEffect(() => {
    const key = pending.current;
    if (key != null && scene?.nodes.some((node) => node.key === key)) {
      pending.current = null;
      setReveal({ key, nonce: Date.now() });
    }
  }, [scene]);

  const openMemory = useCallback(
    (id: string) => {
      setSelected(id);
      if (scene?.nodes.some((node) => node.key === `memory:${id}`)) {
        setReveal({ key: `memory:${id}`, nonce: Date.now() });
      }
    },
    [scene],
  );

  const openEntity = useCallback(
    (entity: { id: string; name: string }, detail: MemoryDetail) => {
      go({ theme: detail.theme ?? NO_THEME_PATH, entity }, 'in');
    },
    [go],
  );

  const queries = { themes, entities, memories };
  const queryFor = queries[level];
  const failed = queryFor.isError;
  const code = (queryFor.error as { response?: { data?: { code?: string } } } | null)?.response
    ?.data?.code;
  const loading = scene == null && !failed && queryFor.isLoading;
  const answered = themes.data != null;
  const nothingYet =
    level === 'themes' &&
    answered &&
    themes.data.themes.length === 0 &&
    (themes.data.unthemed?.memories ?? 0) === 0;

  const crumbs: { label: string; to: MapPath }[] = [
    { label: localize('com_memory_map_all'), to: ROOT },
  ];
  if (path.theme != null) {
    crumbs.push({
      label:
        path.theme.name == null
          ? localize('com_memory_map_no_theme')
          : themeLabel(path.theme.name, localize('com_memory_map_other_theme')),
      to: { theme: path.theme, entity: null },
    });
  }
  if (path.entity != null) {
    crumbs.push({ label: path.entity.name, to: path });
  }

  let summary = '';
  if (level === 'themes' && themes.data) {
    const total = themes.data.totalThemes;
    summary = `${counted(localize, 'com_memory_map_themes', total, lang)}, ${counted(localize, 'com_memory_map_memories', themes.data.memories, lang)}`;
    if (scene != null && scene.nodes.length < total) {
      summary = localize('com_memory_map_themes_shown', {
        shown: formatNumber(scene.nodes.length, lang),
        total: formatNumber(total, lang),
      });
    }
  } else if (level === 'entities' && entities.data) {
    summary = localize('com_memory_map_entities_shown', {
      shown: formatNumber(scene?.nodes.length ?? 0, lang),
      total: formatNumber(entities.data.total, lang),
    });
  } else if (level === 'memories' && memories.data) {
    summary = localize('com_memory_map_memories_shown', {
      total: formatNumber(memories.data.total, lang),
      shown: formatNumber(scene?.nodes.length ? scene.nodes.length - 1 : 0, lang),
    });
  }
  if (range !== 'all') {
    summary = `${summary} \u00b7 ${localize(WINDOW_KEY[range])}`;
  }
  const hubs = themes.data?.hubs ?? [];
  const levelLabel = localize('com_memory_map_label');
  /** A level that opened on a few of what it holds (and has more to draw) offers the next few. */
  let hasMore = false;
  if (scene != null && level === 'entities') {
    hasMore = scene.nodes.length < (entities.data?.nodes.length ?? 0);
  } else if (scene != null && level === 'memories') {
    hasMore = scene.nodes.length - 1 < shownMemories.length;
  }
  const sceneKey = `${level}:${path.theme?.id ?? ''}:${path.entity?.id ?? ''}:${range}:${type ?? ''}:${more}`;

  let body: JSX.Element;
  if (failed) {
    const missing = statusOf(queryFor.error) === 404 && code === 'MEMORY_NOT_CONFIGURED';
    body = (
      <div
        role="alert"
        className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
      >
        <p>{localize(missing ? 'com_memory_not_configured' : 'com_memory_error')}</p>
        {missing ? null : (
          <Button type="button" variant="outline" size="sm" onClick={() => queryFor.refetch()}>
            {localize('com_memory_retry')}
          </Button>
        )}
      </div>
    );
  } else if (loading) {
    body = (
      <div className={cn(CANVAS_FRAME, 'flex items-center justify-center')}>
        <Loading label={localize('com_memory_loading')} />
      </div>
    );
  } else if (nothingYet) {
    body = (
      <div className="bg-surface-secondary flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
        <h2 className="text-base font-semibold text-balance">
          {localize('com_memory_map_empty_title')}
        </h2>
        <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
          {localize('com_memory_map_empty_body')}
        </p>
      </div>
    );
  } else if (scene != null && list) {
    body = (
      <div className="border-border-medium rounded-xl border">
        <MapList
          scene={scene}
          label={levelLabel}
          selectedKey={selected ? `memory:${selected}` : null}
          onOpen={open}
        />
      </div>
    );
  } else if (scene != null) {
    body = (
      <div className={CANVAS_FRAME}>
        <MapCanvas
          scene={scene}
          sceneKey={sceneKey}
          label={levelLabel}
          direction={direction}
          selectedKey={selected ? `memory:${selected}` : null}
          reveal={reveal}
          reducedMotion={reduced}
          onOpen={open}
          onUp={level === 'themes' ? null : up}
        />
      </div>
    );
  } else {
    body = <></>;
  }

  return (
    <div className="flex items-start gap-6" data-testid="memory-map" data-level={level}>
      <div className="min-w-0 flex-1">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 basis-80">
            <nav aria-label={localize('com_memory_map_where')} className="min-w-0">
              <ol className="flex flex-wrap items-center gap-1">
                {crumbs.map((crumb, at) => {
                  const last = at === crumbs.length - 1;
                  return (
                    <li key={`${crumb.label}-${at}`} className="flex items-center gap-1">
                      {at > 0 ? (
                        <ChevronRight className="text-text-tertiary size-3.5" aria-hidden="true" />
                      ) : null}
                      <button
                        type="button"
                        data-testid="memory-map-crumb"
                        aria-current={last ? 'page' : undefined}
                        disabled={last}
                        onClick={() => go(crumb.to, 'out')}
                        className={cn(
                          'duration-motion-fast inline-flex h-9 max-w-56 items-center truncate rounded-lg px-3 text-sm transition-colors',
                          'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
                          last
                            ? 'bg-surface-tertiary text-text-primary font-semibold'
                            : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary',
                        )}
                      >
                        {crumb.label}
                      </button>
                    </li>
                  );
                })}
              </ol>
            </nav>
            <p
              className="text-text-secondary mt-1 px-1 text-sm"
              role="status"
              data-testid="memory-map-summary"
            >
              {summary}
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {hasMore ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid="memory-map-more"
                onClick={() => {
                  setDirection(null);
                  setMore((now) => now + 1);
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                {localize('com_memory_more')}
              </Button>
            ) : null}
            <div className="w-full sm:w-72">{search}</div>
            {phone ? null : (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid="memory-map-as-list"
                aria-pressed={asList}
                onClick={() => setAsList((now) => !now)}
              >
                {asList ? (
                  <MapIcon className="size-4" aria-hidden="true" />
                ) : (
                  <List className="size-4" aria-hidden="true" />
                )}
                {localize(asList ? 'com_memory_map_as_map' : 'com_memory_map_as_list')}
              </Button>
            )}
          </div>
        </div>
        {body}
        {scene != null && !failed ? (
          <div className="text-text-secondary mt-3 flex flex-col gap-1.5 px-1 text-xs">
            {level === 'memories' && !list ? (
              <ul
                className="flex flex-wrap gap-x-4 gap-y-1"
                aria-label={localize('com_memory_filter_label')}
              >
                {(['world', 'experience', 'observation'] as const).map((kind) => (
                  <li key={kind} className="flex items-center gap-1.5">
                    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                      {LEGEND_SHAPE[kind]}
                    </svg>
                    {localize(TYPE_LABEL_KEY[kind])}
                  </li>
                ))}
              </ul>
            ) : null}
            {level === 'themes' && !list && scene.edges.length > 0 ? (
              <p data-testid="memory-map-themes-legend">
                {localize('com_memory_map_themes_legend')}
              </p>
            ) : null}
            {level === 'entities' ? (
              <ul
                className="flex flex-wrap gap-x-4 gap-y-1"
                aria-label={localize('com_memory_map_kinds_label')}
                data-testid="memory-map-kinds"
              >
                {KIND_ORDER.map((kind) => (
                  <li key={kind} className="flex items-center gap-1.5">
                    <KindGlyph kind={kind} className="fill-text-primary" />
                    {localize(KIND_KEY[kind])}
                  </li>
                ))}
              </ul>
            ) : null}
            {level === 'entities' && !list ? (
              <p>{localize('com_memory_map_entities_legend')}</p>
            ) : null}
            {level !== 'memories' && hubs.length > 0 ? (
              <p data-testid="memory-map-hubs">
                {localize('com_memory_map_hubs', { names: hubs.join(', ') })}
              </p>
            ) : null}
            {list ? null : <p>{localize('com_memory_map_hint')}</p>}
          </div>
        ) : null}
      </div>
      {selected != null ? (
        <DetailPanel
          label={localize('com_memory_map_detail_title')}
          onClose={() => setSelected(null)}
          testId="memory-map-detail"
        >
          <MemoryDetailBody
            id={selected}
            onOpenMemory={openMemory}
            onOpenEntity={openEntity}
            onRemove={onAsk}
          />
        </DetailPanel>
      ) : null}
    </div>
  );
}
