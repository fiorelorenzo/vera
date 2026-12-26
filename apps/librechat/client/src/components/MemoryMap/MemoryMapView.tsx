import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { CircleHelp, List, Maximize, Minus, Plus } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { request } from 'librechat-data-provider';
import { Button, Popover, PopoverContent, PopoverTrigger, useMediaQuery } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { DETAIL_DOCKED_QUERY } from '~/components/PageShell/DetailPanel';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils/format';
import { cn } from '~/utils';
import store from '~/store';
import { TypeChip } from '../MemoryBrowser/MemoryCards';
import { splitMemoryText } from '../MemoryBrowser/text';
import type { MemoryItem, MemoryType } from '../MemoryBrowser/types';
import MapCanvas from './MapCanvas';
import type { MapHandle } from './MapCanvas';
import type { FlyTarget } from './MapSearch';
import { projectColour } from './colours';
import MemoryDetailBody from './MemoryDetailBody';
import MemoryPopup, { useEscapeToClose } from './MemoryPopup';
import type { PopupHandle } from './MemoryPopup';
import { POPUP_GAP, POPUP_MARGIN } from './placePopup';
import type { Size } from './camera';
import type { Layout } from './payload';
import { POINT } from './renderer';
import { MAP_ROOT, useMapLayout, useMapLinks, useMapPoint, useMapSnippets } from './useMemoryMap';
import type { Clear } from './links';
import { themeLabel } from './types';
import type { LocateAnswer, MapMemory } from './types';
import { counted } from './words';

export type MapFly = FlyTarget & { nonce: number; byKeyboard: boolean };

const TYPES: MemoryType[] = ['world', 'experience', 'observation'];
const DAY_MS = 86_400_000;
/** What a memory flown to leaves at its right for the popup: its width (`w-96`), the gap to its point and the map's margin. */
const POPUP_ROOM = 384 + POPUP_GAP + POPUP_MARGIN;

/** Per point, whether it is drawn, dimmed by a filter or gone: all from the download, so a filter asks nothing of the server. */
export function statesOf(
  layout: Layout,
  type: MemoryType | null,
  windowFrom: string | undefined,
  gone: ReadonlySet<number>,
  /** The one project that stands out, by its index in the layout, or -1. */
  project = -1,
): Uint8Array {
  const kind = type == null ? -1 : TYPES.indexOf(type);
  const from = windowFrom === undefined ? 0 : Math.floor(Date.parse(windowFrom) / DAY_MS);
  const out = new Uint8Array(layout.count);
  for (let i = 0; i < layout.count; i += 1) {
    if (
      (kind >= 0 && layout.type[i] !== kind) ||
      layout.day[i] < from ||
      (project >= 0 && layout.cells[layout.cell[i]][0] !== project)
    )
      out[i] = POINT.dimmed;
  }
  for (const i of gone) if (i < out.length) out[i] = POINT.gone;
  return out;
}

/** The open memory on a narrow window: a sheet from the bottom, over the map, which stays in sight above it. */
function Sheet({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => sheet.current?.focus({ preventScroll: true }), []);
  useEscapeToClose(onClose);
  return (
    <aside
      ref={sheet}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      data-testid="memory-map-sheet"
      className="bg-surface-primary text-text-primary border-border-medium fixed inset-x-0 bottom-0 z-40 h-[55dvh] overflow-y-auto rounded-t-2xl border-t outline-none"
    >
      {children}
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
    <section aria-labelledby="memory-map-closest" className="border-border-light border-t pt-4">
      <h3 id="memory-map-closest" className="mb-1 text-sm font-semibold">
        {localize('com_memory_map_closest')}
      </h3>
      <ul className="divide-border-light -mx-2 flex flex-col divide-y">
        {memories.map((one) => (
          <li key={one.id}>
            <button
              type="button"
              data-testid="memory-map-closest"
              onClick={() => onOpen(one)}
              className="duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary flex w-full flex-col items-start gap-1.5 rounded-md px-2 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            >
              <span dir="auto" className="text-text-primary line-clamp-2 text-sm break-words">
                {splitMemoryText(one.text).sentence}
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

/** The control that says how the map is moved: what a mouse and a finger do, and what the keys do. */
function Help() {
  const localize = useLocalize();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-11"
          aria-label={localize('com_memory_map_help')}
          data-testid="memory-map-help"
        >
          <CircleHelp className="size-4" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="flex flex-col gap-2 p-4 text-sm">
          <p>{localize('com_memory_map_hint')}</p>
          <p className="text-text-secondary">{localize('com_memory_map_keys')}</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The memory that is open: its point in the layout (-1 when the layout does not hold it, or while it is being found) and its id. `turn`
 * counts the openings, so that each one asked for with the keyboard takes the focus.
 */
type Open = {
  index: number;
  id: string | null;
  seeking: boolean;
  byKeyboard: boolean;
  turn: number;
};

/**
 * The Mappa view: every memory of the archive on one canvas, grouped by project and theme (docs/develop/head/memory.md). Names appear as the view comes
 * closer; a tap flies into a project or a theme, or opens a memory beside its point with its closest ones; the search flies to what it finds.
 */
export default function MemoryMapView({
  type,
  project,
  removedIds,
  fly,
  windowFrom,
  corner,
  onAsk,
  onShowList,
  onFlown,
}: {
  type: MemoryType | null;
  /** The project chosen beside the map, by name: it stands out and the camera goes to it. */
  project: string | null;
  removedIds: ReadonlySet<string>;
  fly: MapFly | null;
  /** The first day of the period filter (`all` has none). */
  windowFrom: string | undefined;
  /** The control at the map's top left corner, which brings the column back. */
  corner?: ReactNode;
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
  const popup = useRef<PopupHandle>(null);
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
  const links = useMapLinks(version);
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
  const room = useRef(0);
  room.current = docked ? POPUP_ROOM : 0;
  /** Counts the openings: an older memory's place that arrives after a newer one was asked for is dropped. */
  const turns = useRef(0);

  /** Opens a memory wherever it is on the map, flying there when `move`. One the layout does not hold opens all the same. */
  const reveal = useCallback((id: string, move: boolean, byKeyboard: boolean) => {
    const turn = ++turns.current;
    setOpen({ index: -1, id, seeking: true, byKeyboard, turn });
    const found = (index: number) =>
      setOpen((now) => (now?.turn === turn ? { ...now, index, seeking: false } : now));
    request
      .get<LocateAnswer>(`${MAP_ROOT}/layout/locate?id=${encodeURIComponent(id)}`)
      .then((answered) => {
        const at = answered.version === versionNow.current ? answered.points[0]?.index : undefined;
        if (turn !== turns.current) return;
        found(at ?? -1);
        if (move && at !== undefined) canvas.current?.flyToPoint(at, room.current);
      })
      .catch(() => found(-1));
  }, []);

  /** A layout made since this one numbers its points anew. */
  const stale = [point.error, links.error].some(
    (error) => (error as { response?: { status?: number } } | null)?.response?.status === 409,
  );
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
    if (lastId.current != null) reveal(lastId.current, false, false);
    else setOpen(null);
  }, [version, reveal]);

  useEffect(() => {
    if (open != null && open.index >= 0 && openId != null && removedIds.has(openId)) {
      setGone((now) => new Set(now).add(open.index));
      setOpen(null);
    }
  }, [removedIds, openId, open]);

  /** Opened with the keyboard: the focus goes into the popup. A phone's sheet takes it by itself. */
  useEffect(() => {
    if (open?.byKeyboard) popup.current?.focus();
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.turn]);

  const chosen =
    project == null ? -1 : (layout?.projects.findIndex((p) => p.name === project) ?? -1);
  const states = useMemo(
    () => (layout ? statesOf(layout, type, windowFrom, gone, chosen) : new Uint8Array()),
    [layout, type, windowFrom, gone, chosen],
  );
  const neighbours = useMemo(() => answer?.neighbours.map((one) => one.index) ?? [], [answer]);
  const words = useMemo(
    () =>
      wanted.length === 0
        ? []
        : (snippets.data?.points.map((one) => ({
            index: one.index,
            text: splitMemoryText(one.text).sentence,
          })) ?? []),
    [wanted, snippets.data],
  );

  const projectName = useCallback(
    (index: number) => {
      const found = layout?.projects[index];
      return found ? found.name || localize('com_memory_map_no_project') : '';
    },
    [layout, localize],
  );
  const themeName = useCallback(
    (index: number) =>
      themeLabel(layout?.themes[index]?.name ?? '', localize('com_memory_map_other_theme')),
    [layout, localize],
  );

  /** The project of a point, with the colour it has on the map. */
  const projectOfPoint = (index: number) => {
    if (!layout || index < 0 || index >= layout.count) return null;
    const at = layout.cells[layout.cell[index]][0];
    return { name: projectName(at), colour: projectColour(at, layout.projects[at].name) };
  };

  const select = useCallback(
    (index: number, byKeyboard: boolean) => {
      const turn = ++turns.current;
      setOpen({ index, id: null, seeking: false, byKeyboard, turn });
      /** Under a sheet the point goes to the middle of what is left of the map; beside a popup it stays where it was tapped. */
      if (docked) canvas.current?.show(index);
      else canvas.current?.centre(index);
    },
    [docked],
  );
  const background = useCallback(() => {
    turns.current += 1;
    setOpen(null);
  }, []);
  const follow = useCallback(
    (at: { x: number; y: number } | null, size: Size, flying: boolean, clear: Clear | null) => {
      popup.current?.follow(at, size, flying, clear);
    },
    [],
  );
  const takeFocusBack = useCallback(() => canvas.current?.focus(), []);
  const settle = useCallback((cell: number, points: number[], aimed: number) => {
    setMiddle(cell);
    setTarget(aimed);
    setNear((now) => (now.join() === points.join() ? now : points));
  }, []);
  const unsupport = useCallback(() => setUnsupported(true), []);

  /** The project chosen beside the map: the camera goes to it, and back to the whole map when the choice is cleared. */
  const shownProject = useRef<string | null>(null);
  useEffect(() => {
    if (!layout || shownProject.current === project) return;
    shownProject.current = project;
    setFocusTheme(-1);
    background();
    const to = layout.projects[chosen];
    if (to) canvas.current?.flyToCircle(to.x, to.y, to.r);
    else canvas.current?.fit();
    // Once per choice, as soon as there is a map to fly on: a refreshed map does not fly again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, layout != null]);

  /** A search result: the camera goes to its place, and a memory opens. Each is taken once, as soon as there is a map to take it on. */
  useEffect(() => {
    if (fly == null || !layout) return;
    onFlown();
    if (fly.kind === 'memory') {
      reveal(fly.memoryId, true, fly.byKeyboard);
      return;
    }
    const theme = layout.themes.findIndex((one) => one.id === fly.theme.id);
    const [best] = layout.cells
      .filter((cell) => theme >= 0 && cell[1] === theme)
      .sort((a, b) => b[5] - a[5]);
    if (best) {
      background();
      setFocusTheme(theme);
      canvas.current?.flyToCircle(best[2], best[3], best[4]);
    }
    // A result is picked once per `nonce`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fly?.nonce, layout != null]);

  /** The sheet's content, where the keyboard waits while a neighbour's words are on their way: the row that was pressed is gone by then. */
  const sheetRef = useRef<HTMLDivElement>(null);
  const walk = useCallback((memory: MapMemory) => {
    (popup.current ?? sheetRef.current)?.focus();
    const turn = ++turns.current;
    setOpen({ index: memory.index, id: memory.id, seeking: false, byKeyboard: false, turn });
    canvas.current?.flyToPoint(memory.index, room.current);
  }, []);

  const close = useCallback(() => {
    turns.current += 1;
    setOpen(null);
    canvas.current?.focus();
  }, []);

  const status = (query.error as { response?: { status?: number } } | null)?.response?.status;
  const title = localize('com_memory_map_detail_title');
  const cornerControl = corner ? (
    <div className="bg-surface-primary absolute top-3 left-3 z-10 rounded-lg">{corner}</div>
  ) : null;

  const detail = open ? (
    <MemoryDetailBody
      id={openId}
      project={projectOfPoint(open.index)}
      onRemove={onAsk}
      onClose={close}
    >
      <Closest memories={point.data?.neighbours ?? []} onOpen={walk} />
    </MemoryDetailBody>
  ) : null;

  let body: JSX.Element;
  // A refresh that fails keeps the map already drawn.
  if (!layout && query.isError && status === 404) {
    body = (
      <div className="bg-surface-secondary relative flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        {cornerControl}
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
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center p-6">
        {cornerControl}
        <div
          role="alert"
          className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
        >
          <p>{localize('com_memory_error')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
            {localize('com_memory_retry')}
          </Button>
        </div>
      </div>
    );
  } else if (unsupported) {
    body = (
      <div className="bg-surface-secondary relative flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        {cornerControl}
        <p className="text-text-secondary max-w-sm text-sm text-pretty">
          {localize('com_memory_map_no_webgl')}
        </p>
        <Button type="button" variant="outline" className="min-h-11" onClick={onShowList}>
          <List className="size-4" aria-hidden="true" />
          {localize('com_memory_map_as_list')}
        </Button>
      </div>
    );
  } else if (!layout) {
    body = (
      <div className="bg-surface-secondary relative flex min-h-0 flex-1 items-center justify-center">
        {cornerControl}
        <Loading label={localize('com_memory_loading')} />
      </div>
    );
  } else {
    body = (
      // Under an open sheet the map takes the top of the screen, so that the point in its middle is never behind it.
      <div
        data-testid="memory-map-frame"
        className={cn(
          'bg-surface-secondary overflow-hidden',
          open != null && !docked
            ? 'fixed inset-x-0 top-0 z-30 h-[45dvh]'
            : 'relative min-h-0 flex-1',
        )}
      >
        <MapCanvas
          ref={canvas}
          layout={layout}
          states={states}
          focusTheme={focusTheme}
          selected={open?.index ?? -1}
          neighbours={neighbours}
          closest={links.data ?? null}
          snippets={words}
          label={localize('com_memory_map_label')}
          keysHint={localize('com_memory_map_keys')}
          reducedMotion={reduced}
          projectName={projectName}
          themeName={themeName}
          onSelect={select}
          onBackground={background}
          onFrame={follow}
          onFocusTheme={setFocusTheme}
          onSettle={settle}
          onUnsupported={unsupport}
        />
        {cornerControl}
        <div className="bg-surface-primary absolute top-3 right-3 z-10 rounded-lg">
          <Help />
        </div>
        <div className="border-border-medium bg-surface-primary divide-border-light absolute right-3 bottom-3 z-10 flex flex-col divide-y overflow-hidden rounded-lg border">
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
              variant="ghost"
              size="icon"
              className="size-11"
              aria-label={localize(label)}
              onClick={onClick}
            >
              <Icon className="size-4" aria-hidden="true" />
            </Button>
          ))}
        </div>
        {open != null && docked ? (
          <MemoryPopup
            ref={popup}
            label={title}
            memory={openId}
            detached={open.index < 0 && !open.seeking}
            onClose={close}
            onFocusLost={takeFocusBack}
          >
            {detail}
          </MemoryPopup>
        ) : null}
      </div>
    );
  }

  const centre = layout && middle >= 0 ? layout.cells[middle] : undefined;
  const aimed = target >= 0 ? words.find((one) => one.index === target) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="memory-map">
      {body}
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
      {open != null && !docked ? (
        <Sheet label={title} onClose={close}>
          <div ref={sheetRef} tabIndex={-1} className="outline-none">
            {detail}
          </div>
        </Sheet>
      ) : null}
    </div>
  );
}
