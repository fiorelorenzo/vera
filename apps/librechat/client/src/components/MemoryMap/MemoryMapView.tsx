import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { List, Maximize, Minus, Plus, X } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { request } from 'librechat-data-provider';
import { Button, useMediaQuery } from '@librechat/client';
import { Loading } from '~/components/Loading';
import {
  DETAIL_DOCKED_QUERY,
  DetailPanel,
  escapeBelongsToPopup,
} from '~/components/PageShell/DetailPanel';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils/format';
import { cn } from '~/utils';
import store from '~/store';
import { TypeChip } from '../MemoryBrowser/MemoryCards';
import { cleanMemoryText } from '../MemoryBrowser/text';
import type { MemoryItem, MemoryType } from '../MemoryBrowser/types';
import MapCanvas from './MapCanvas';
import type { MapHandle } from './MapCanvas';
import type { FlyTarget } from './MapSearch';
import MemoryDetailBody from './MemoryDetailBody';
import type { Layout } from './payload';
import { POINT } from './renderer';
import { MAP_ROOT, useMapLayout, useMapPoint, useMapSnippets } from './useMemoryMap';
import { themeLabel } from './types';
import type { LocateAnswer, MapMemory } from './types';
import { counted } from './words';

export type MapFly = FlyTarget & { nonce: number };

/** The room the map takes: what is left of the screen under the page's header, never less than 20rem; loading keeps it, so the page does not jump. */
const ROOM = 'relative flex min-h-80 flex-1 flex-col';
const FRAME = 'rounded-xl border border-border-medium bg-surface-secondary';

const TYPES: MemoryType[] = ['world', 'experience', 'observation'];
const DAY_MS = 86_400_000;

/** Per point, whether it is drawn, dimmed by a filter or gone: all from the download, so a filter asks nothing of the server. */
export function statesOf(
  layout: Layout,
  type: MemoryType | null,
  windowFrom: string | undefined,
  gone: ReadonlySet<number>,
): Uint8Array {
  const kind = type == null ? -1 : TYPES.indexOf(type);
  const from = windowFrom === undefined ? 0 : Math.floor(Date.parse(windowFrom) / DAY_MS);
  const out = new Uint8Array(layout.count);
  for (let i = 0; i < layout.count; i += 1) {
    if ((kind >= 0 && layout.type[i] !== kind) || layout.day[i] < from) out[i] = POINT.dimmed;
  }
  for (const i of gone) if (i < out.length) out[i] = POINT.gone;
  return out;
}

/** The open memory on a phone: a sheet from the bottom, over the map, which stays in sight above it. */
function Sheet({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const localize = useLocalize();
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !escapeBelongsToPopup()) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside
      role="dialog"
      aria-label={label}
      data-testid="memory-map-sheet"
      className="bg-surface-primary text-text-primary border-border-medium fixed inset-x-0 bottom-0 z-40 flex h-[55dvh] flex-col rounded-t-2xl border-t"
    >
      <div className="flex justify-end px-2 pt-2">
        <Button
          ref={close}
          type="button"
          variant="subtle"
          size="icon"
          className="size-11"
          aria-label={localize('com_ui_close')}
          onClick={onClose}
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </Button>
      </div>
      <div className="min-h-0 overflow-y-auto">{children}</div>
    </aside>
  );
}

/** The closest memories of the open one, each a step to it. */
function Closest({
  memories,
  onOpen,
}: {
  memories: MapMemory[];
  onOpen: (memory: MapMemory) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  if (memories.length === 0) return null;
  return (
    <section aria-labelledby="memory-map-closest" className="px-5 pb-6">
      <h3 id="memory-map-closest" className="mb-1 text-sm font-semibold">
        {localize('com_memory_map_closest')}
      </h3>
      <ul className="divide-border-light flex flex-col divide-y">
        {memories.map((one) => (
          <li key={one.id}>
            <button
              type="button"
              data-testid="memory-map-closest"
              onClick={() => onOpen(one)}
              className="duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary flex w-full flex-col items-start gap-1.5 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            >
              <span dir="auto" className="text-text-primary line-clamp-3 text-sm break-words">
                {cleanMemoryText(one.text)}
              </span>
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {one.type ? <TypeChip type={one.type} /> : null}
                {one.at ? (
                  <time dateTime={one.at} className="text-text-secondary text-xs">
                    {formatWhen(one.at, lang)}
                  </time>
                ) : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The point that is open: its index in the layout (-1 when the layout does not hold it yet) and its memory. */
type Open = { index: number; id: string | null };

/**
 * The Mappa tab: every memory of the archive on one canvas, grouped by project and theme (docs/head/memory.md). Names appear as the view comes
 * closer; a tap flies into a project or a theme, or opens a memory with its closest ones; the search flies to what it finds.
 */
export default function MemoryMapView({
  type,
  removedIds,
  fly,
  search,
  windowFrom,
  onAsk,
  onShowList,
  onFlown,
}: {
  type: MemoryType | null;
  removedIds: ReadonlySet<string>;
  fly: MapFly | null;
  /** The search of the map, which sits in the map's own header. */
  search: ReactNode;
  /** The first day of the period filter (`all` has none). */
  windowFrom: string | undefined;
  onAsk: (item: MemoryItem) => void;
  onShowList: () => void;
  /** The search result was taken: it is not to be flown to again. */
  onFlown: () => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const docked = useMediaQuery(DETAIL_DOCKED_QUERY);
  const canvas = useRef<MapHandle>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [focusTheme, setFocusTheme] = useState(-1);
  const [middle, setMiddle] = useState(-1);
  const [near, setNear] = useState<number[]>([]);
  const [gone, setGone] = useState<ReadonlySet<number>>(new Set());
  const [target, setTarget] = useState(-1);

  const query = useMapLayout();
  const layout = query.data?.layout;
  const version = query.data?.version ?? '';
  const point = useMapPoint(version, open != null && open.index >= 0 ? open.index : null);
  /** The words of the points around the middle, and of the one Enter would open. */
  const wanted = useMemo(
    () => (target < 0 || near.includes(target) ? near : [target, ...near.slice(0, 23)]),
    [near, target],
  );
  const snippets = useMapSnippets(version, wanted);

  // While the next point's answer is on its way the last one's is still held: it says nothing of this one.
  const answer = point.isPreviousData ? undefined : point.data;
  const openId = open?.id ?? answer?.memory.id ?? null;
  const lastId = useRef<string | null>(null);
  lastId.current = open == null ? null : openId;
  const versionNow = useRef(version);
  versionNow.current = version;
  /** The newest memory asked to be found on the map: an older answer that arrives later is dropped. */
  const seeking = useRef(0);

  /** Opens a memory wherever it is on the map, flying there when `move`. One the layout does not hold yet opens all the same. */
  const reveal = useCallback((id: string, move: boolean) => {
    const turn = ++seeking.current;
    setOpen({ index: -1, id });
    request
      .get<LocateAnswer>(`${MAP_ROOT}/layout/locate?id=${encodeURIComponent(id)}`)
      .then((found) => {
        const at = found.version === versionNow.current ? found.points[0]?.index : undefined;
        if (turn !== seeking.current || at === undefined) return;
        setOpen((now) => (now?.id === id ? { index: at, id } : now));
        if (move) canvas.current?.flyToPoint(at);
      })
      .catch(() => undefined);
  }, []);

  /** A layout made since this one numbers its points anew. */
  const stale =
    (point.error as { response?: { status?: number } } | null)?.response?.status === 409;
  const { refetch } = query;
  useEffect(() => {
    if (stale) void refetch();
  }, [stale, refetch]);
  /** A new layout numbers its points anew; the open memory is found again in it, and the view stays where it is. */
  useEffect(() => {
    setNear([]);
    setTarget(-1);
    setGone(new Set());
    setFocusTheme(-1);
    if (lastId.current != null) reveal(lastId.current, false);
    else setOpen(null);
  }, [version, reveal]);

  useEffect(() => {
    if (open != null && open.index >= 0 && openId != null && removedIds.has(openId)) {
      setGone((now) => new Set(now).add(open.index));
      setOpen(null);
    }
  }, [removedIds, openId, open]);

  const states = useMemo(
    () => (layout ? statesOf(layout, type, windowFrom, gone) : new Uint8Array()),
    [layout, type, windowFrom, gone],
  );
  const neighbours = useMemo(() => answer?.neighbours.map((one) => one.index) ?? [], [answer]);
  const words = useMemo(
    () =>
      wanted.length === 0
        ? []
        : (snippets.data?.points.map((one) => ({
            index: one.index,
            text: cleanMemoryText(one.text),
          })) ?? []),
    [wanted, snippets.data],
  );

  const projectName = useCallback(
    (index: number) => {
      const project = layout?.projects[index];
      return project ? project.name || localize('com_memory_map_no_project') : '';
    },
    [layout, localize],
  );
  const themeName = useCallback(
    (index: number) =>
      themeLabel(layout?.themes[index]?.name ?? '', localize('com_memory_map_other_theme')),
    [layout, localize],
  );

  const select = useCallback(
    (index: number) => {
      setOpen({ index, id: null });
      if (!docked) canvas.current?.centre(index);
    },
    [docked],
  );
  const settle = useCallback((cell: number, points: number[], aimed: number) => {
    setMiddle(cell);
    setTarget(aimed);
    setNear((now) => (now.join() === points.join() ? now : points));
  }, []);
  const unsupport = useCallback(() => setUnsupported(true), []);

  /** A search result: the camera goes to its place, and a memory opens. Each is taken once, as soon as there is a map to take it on. */
  useEffect(() => {
    if (fly == null || !layout) return;
    onFlown();
    if (fly.kind === 'memory') {
      reveal(fly.memoryId, true);
      return;
    }
    const theme = layout.themes.findIndex((one) => one.id === fly.theme.id);
    const [best] = layout.cells
      .filter((cell) => theme >= 0 && cell[1] === theme)
      .sort((a, b) => b[5] - a[5]);
    if (best) {
      setOpen(null);
      setFocusTheme(theme);
      canvas.current?.flyToCircle(best[2], best[3], best[4]);
    }
    // A result is picked once per `nonce`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fly?.nonce, layout != null]);

  /** The panel, where the keyboard waits while a neighbour's words are on their way: the row that was pressed is gone by then. */
  const panelRef = useRef<HTMLDivElement>(null);
  const walk = useCallback((memory: MapMemory) => {
    panelRef.current?.focus({ preventScroll: true });
    seeking.current += 1;
    setOpen({ index: memory.index, id: memory.id });
    canvas.current?.flyToPoint(memory.index);
  }, []);

  const close = useCallback(() => {
    seeking.current += 1;
    setOpen(null);
    canvas.current?.focus();
  }, []);

  const status = (query.error as { response?: { status?: number } } | null)?.response?.status;

  const listButton = (
    <Button type="button" variant="outline" className="min-h-11" onClick={onShowList}>
      <List className="size-4" aria-hidden="true" />
      <span className="max-md:sr-only">{localize('com_memory_map_as_list')}</span>
    </Button>
  );

  let body: JSX.Element;
  // A refresh that fails keeps the map already drawn.
  if (!layout && query.isError && status === 404) {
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
  } else if (!layout && query.isError) {
    body = (
      <div
        role="alert"
        className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
      >
        <p>{localize('com_memory_error')}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
          {localize('com_memory_retry')}
        </Button>
      </div>
    );
  } else if (unsupported) {
    body = (
      <div className="bg-surface-secondary flex flex-col items-center gap-3 rounded-2xl px-6 py-16 text-center">
        <p className="text-text-secondary max-w-sm text-sm text-pretty">
          {localize('com_memory_map_no_webgl')}
        </p>
        {listButton}
      </div>
    );
  } else if (!layout) {
    body = (
      <div className={ROOM}>
        <div className={`${FRAME} absolute inset-0 flex items-center justify-center`}>
          <Loading label={localize('com_memory_loading')} />
        </div>
      </div>
    );
  } else {
    body = (
      <div className={ROOM}>
        {/* Under an open sheet the map takes the top of the screen, so that the point in its middle is never behind it. */}
        <div
          data-testid="memory-map-frame"
          className={cn(
            FRAME,
            open != null && !docked ? 'fixed inset-x-0 top-0 z-30 h-[45dvh]' : 'absolute inset-0',
          )}
        >
          <MapCanvas
            ref={canvas}
            layout={layout}
            states={states}
            focusTheme={focusTheme}
            selected={open?.index ?? -1}
            neighbours={neighbours}
            snippets={words}
            label={localize('com_memory_map_label')}
            keysHint={localize('com_memory_map_keys')}
            reducedMotion={reduced}
            projectName={projectName}
            themeName={themeName}
            onSelect={select}
            onFocusTheme={setFocusTheme}
            onSettle={settle}
            onUnsupported={unsupport}
          />
          <div className="absolute right-2 bottom-2 flex flex-col gap-1">
            {(
              [
                ['com_memory_map_zoom_in', Plus, () => canvas.current?.zoom(1.6)],
                ['com_memory_map_zoom_out', Minus, () => canvas.current?.zoom(1 / 1.6)],
                [
                  'com_memory_map_fit',
                  Maximize,
                  () => {
                    setFocusTheme(-1);
                    canvas.current?.fit();
                  },
                ],
              ] as const
            ).map(([label, Icon, onClick]) => (
              <Button
                key={label}
                type="button"
                variant="outline"
                size="icon"
                className="size-11"
                aria-label={localize(label)}
                onClick={onClick}
              >
                <Icon className="size-4" aria-hidden="true" />
              </Button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const centre = layout && middle >= 0 ? layout.cells[middle] : undefined;
  const aimed = target >= 0 ? words.find((one) => one.index === target) : undefined;
  const panel = (
    <div ref={panelRef} tabIndex={-1} className="outline-none">
      {openId != null ? (
        <MemoryDetailBody id={openId} onRemove={onAsk} />
      ) : (
        <Loading label={localize('com_memory_loading')} />
      )}
      <Closest memories={point.data?.neighbours ?? []} onOpen={walk} />
    </div>
  );
  const title = localize('com_memory_map_detail_title');

  return (
    <div className="flex flex-1 items-start gap-6" data-testid="memory-map">
      <div className="flex min-w-0 flex-1 flex-col self-stretch">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <p
            className="text-text-secondary px-1 text-sm max-md:sr-only"
            role="status"
            data-testid="memory-map-summary"
          >
            {layout
              ? [
                  counted(localize, 'com_memory_map_memories', layout.count, lang),
                  counted(localize, 'com_memory_map_themes', layout.themes.length, lang),
                  counted(localize, 'com_memory_map_projects', layout.projects.length, lang),
                ].join(', ')
              : ''}
          </p>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="min-w-0 flex-1 sm:w-72">{search}</div>
            {listButton}
          </div>
        </div>
        {body}
        {layout && !unsupported ? (
          <p className="text-text-secondary mt-3 px-1 text-xs max-md:hidden">
            {localize('com_memory_map_hint')}
          </p>
        ) : null}
        <p className="sr-only" role="status" data-testid="memory-map-centre">
          {layout && centre
            ? localize('com_memory_map_centre', {
                project: projectName(centre[0]),
                theme: centre[1] >= 0 ? themeName(centre[1]) : localize('com_memory_map_no_theme'),
                memories: counted(localize, 'com_memory_map_memories', centre[5], lang),
              })
            : ''}
          {aimed ? ` ${localize('com_memory_map_target', { text: aimed.text })}` : ''}
        </p>
      </div>
      {open != null && docked ? (
        // The panel takes the row's height and scrolls inside it: it must not set it, or the map grows past the screen.
        <div className="relative w-104 shrink-0 self-stretch">
          <div className="absolute inset-0">
            <DetailPanel
              label={title}
              onClose={close}
              testId="memory-map-detail"
              className="max-h-full"
            >
              {panel}
            </DetailPanel>
          </div>
        </div>
      ) : null}
      {open != null && !docked ? (
        <Sheet label={title} onClose={close}>
          {panel}
        </Sheet>
      ) : null}
    </div>
  );
}
