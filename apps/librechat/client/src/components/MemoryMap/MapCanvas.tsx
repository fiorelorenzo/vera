import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import {
  between,
  buildGrid,
  cellAt,
  circleBox,
  eachIn,
  fitAll,
  frame,
  nearest,
  place,
  projectAt,
  toMap,
  toScreen,
  zoomAt,
} from './camera';
import type { Box, Camera, Grid, Size } from './camera';
import { SERIES_TOKENS, TINTS } from './colours';
import { bezierEasing } from './easing';
import {
  DENSITIES,
  LINK_DENSITY,
  clearOf,
  farLinks,
  linkedTo,
  nearLinks,
  openLinks,
  openZoom,
  strokesFor,
  themeLinks,
} from './links';
import type { Clear } from './links';
import type { Layout, Nearest } from './payload';
import { OVER, POINT, UNDER, createRenderer } from './renderer';
import type { Colours, LayerName, Renderer, Rgb } from './renderer';

export type MapHandle = {
  /** Flies to the whole map. */
  fit: () => void;
  zoom: (factor: number) => void;
  /** Flies to a theme's disc, or a project's cloud. */
  flyToCircle: (x: number, y: number, r: number) => void;
  /** Flies close to a point, leaving `room` pixels free at its right when the view is wide enough. */
  flyToPoint: (index: number, room?: number) => void;
  /** Brings a point to the middle, at the zoom in force or close enough to see its links. */
  centre: (index: number) => void;
  /** Where a point stays on screen, comes close enough to see its links. */
  show: (index: number) => void;
  /** Gives the keyboard back to the map. */
  focus: () => void;
};

type Props = {
  layout: Layout;
  /** Per point, one of `POINT`. */
  states: Uint8Array;
  /** The theme (index in the layout) whose links are drawn and whose points stand out, or -1. */
  focusTheme: number;
  /** The open point, or -1, and the points closest to it, each drawn joined to it. */
  selected: number;
  neighbours: number[];
  /** Every point's closest ones, once they have arrived: what joins the memories in view. */
  closest: Nearest | null;
  /** The first words of points near the middle, drawn beside them when close. */
  snippets: { index: number; text: string }[];
  label: string;
  keysHint: string;
  reducedMotion: boolean;
  projectName: (index: number) => string;
  themeName: (index: number) => string;
  onSelect: (index: number, byKeyboard: boolean) => void;
  /** A tap that opened no memory: empty map, or a theme or project being flown into. */
  onBackground: () => void;
  /**
   * After every frame drawn: where the open point is in the view (`null` with none), the view's size, whether a flight is under way, and how far
   * around the point its links are. For what follows the point.
   */
  onFrame: (
    point: { x: number; y: number } | null,
    size: Size,
    flying: boolean,
    clear: Clear | null,
  ) => void;
  onFocusTheme: (theme: number) => void;
  /** The view came to rest: the disc in the middle (or -1), the few points around it when close enough to read them, and, for the keyboard, the point Enter would open (or -1). */
  onSettle: (middleCell: number, near: number[], target: number) => void;
  onUnsupported: () => void;
};

const FLIGHT_MS = 600;
const NEAR_MAX = 24;
/** Close enough to read words: no more than this many points in view. */
const READABLE_POINTS = 500;
const DENSITY = DENSITIES[LINK_DENSITY];

/** A token's `r g b` triplet as the card reads it. */
function rgb(style: CSSStyleDeclaration, name: string): Rgb {
  const parts = style.getPropertyValue(name).trim().split(/\s+/).map(Number);
  return [0, 1, 2].map((i) => (Number.isFinite(parts[i]) ? parts[i] / 255 : 0.5)) as Rgb;
}

const css = (triplet: string, alpha = 1) => `rgb(${triplet} / ${alpha})`;

/**
 * The whole archive on one canvas: points and lines on WebGL, names on a second canvas above them. Drag pans, wheel, pinch and the keys zoom, a
 * tap on a theme or project flies into it, a tap on a point opens it.
 */
const MapCanvas = forwardRef<MapHandle, Props>(function MapCanvas(props, ref) {
  const hintId = useId();
  const host = useRef<HTMLDivElement>(null);
  const glCanvas = useRef<HTMLCanvasElement>(null);
  const textCanvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const view = useRef({
    camera: { x: 32768, y: 32768, k: 0.01 } as Camera,
    size: { width: 0, height: 0 } as Size,
    fitK: 0.01,
    renderer: null as Renderer | null,
    grid: null as Grid | null,
    byCount: [] as number[],
    colours: null as Colours | null,
    ink: { text: '33 33 33', halo: '255 255 255', font: 'sans-serif' },
    ease: (t: number) => t,
    flight: null as { from: Camera; to: Camera; start: number } | null,
    frame: 0,
    settle: 0,
    pointers: new Map<number, { x: number; y: number }>(),
    press: null as { x: number; y: number; at: number; moved: boolean } | null,
    /** Whether the last move was made with the keys, so that the point Enter would open is marked. */
    keyboard: false,
    target: -1,
    links: {} as Partial<Record<LayerName, number[]>>,
    /** The points the open one is joined to. */
    linked: [] as number[],
    /** The view the links between memories were last chosen for. */
    nearFor: '',
  });

  const limits = (): [number, number] => [view.current.fitK * 0.8, view.current.fitK * 400];

  const paintText = useCallback(() => {
    const canvas = textCanvas.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const { camera, size, fitK, ink, byCount } = view.current;
    const { layout, selected, snippets, projectName, themeName, states } = latest.current;
    const ratio = canvas.width / Math.max(1, size.width);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = css(ink.halo, 0.85);
    ctx.fillStyle = css(ink.text);
    const placed: Box[] = [];
    const write = (text: string, x: number, y: number, height: number) => {
      if (x < 0 || y < 0 || x > size.width || y > size.height) return;
      const width = ctx.measureText(text).width;
      /** A name whose place is near an edge is drawn whole, just inside it. */
      const half = width / 2 + 4;
      const cx = Math.max(half, Math.min(size.width - half, x));
      const cy = Math.max(height / 2, Math.min(size.height - height / 2, y));
      if (!place(placed, { left: cx - half, top: cy - height / 2, width: width + 8, height }))
        return;
      ctx.strokeText(text, cx, cy);
      ctx.fillText(text, cx, cy);
    };
    const zoom = camera.k / fitK;
    if (zoom < 6) {
      ctx.font = `600 14px ${ink.font}`;
      layout.projects.forEach((project, i) => {
        const name = projectName(i);
        if (!name) return;
        const [x, y] = toScreen(camera, size, project.x, project.y - project.r);
        write(name, x, Math.max(12, y - 8), 20);
      });
    }
    ctx.font = `500 12px ${ink.font}`;
    let named = 0;
    for (const i of byCount) {
      if (named >= 60) break;
      const [, theme, cx, cy, r] = layout.cells[i];
      if (theme < 0 || r * camera.k < 26) continue;
      const [x, y] = toScreen(camera, size, cx, cy);
      const before = placed.length;
      write(themeName(theme), x, y, 16);
      named += placed.length - before;
    }
    ctx.font = `400 12px ${ink.font}`;
    ctx.textAlign = 'left';
    for (const { index, text } of snippets) {
      if (index >= layout.count || states[index] === POINT.gone) continue;
      const [x, y] = toScreen(camera, size, layout.xy[index * 2], layout.xy[index * 2 + 1]);
      const words = text.split(/\s+/).slice(0, 6).join(' ');
      const width = ctx.measureText(words).width;
      if (x < 0 || y < 0 || x > size.width || y > size.height) continue;
      if (!place(placed, { left: x + 8, top: y - 8, width, height: 16 })) continue;
      ctx.strokeText(words, x + 8, y);
      ctx.fillText(words, x + 8, y);
    }
    if (selected >= 0 && selected < layout.count) {
      /** The memories it is joined to are ringed, so that the far end of each link is found. */
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = css(ink.text);
      for (const other of view.current.linked) {
        if (states[other] === POINT.gone) continue;
        const [x, y] = toScreen(camera, size, layout.xy[other * 2], layout.xy[other * 2 + 1]);
        if (x < 0 || y < 0 || x > size.width || y > size.height) continue;
        ctx.beginPath();
        ctx.arc(x, y, 5, 0, Math.PI * 2);
        ctx.stroke();
      }
      const [x, y] = toScreen(camera, size, layout.xy[selected * 2], layout.xy[selected * 2 + 1]);
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = css(ink.text);
      ctx.stroke();
    }
    const { target, keyboard } = view.current;
    if (keyboard && target >= 0 && target < layout.count && target !== selected) {
      const [x, y] = toScreen(camera, size, layout.xy[target * 2], layout.xy[target * 2 + 1]);
      ctx.beginPath();
      ctx.setLineDash([3, 3]);
      ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = css(ink.text);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }, []);

  const draw = useCallback(() => {
    const state = view.current;
    state.frame = 0;
    if (state.flight) {
      const t = Math.min(1, (performance.now() - state.flight.start) / FLIGHT_MS);
      state.camera = between(state.flight.from, state.flight.to, state.ease(t));
      if (t >= 1) state.flight = null;
      else state.frame = requestAnimationFrame(draw);
    }
    if (!state.renderer || !state.colours || state.size.width === 0) return;
    const zoom = state.camera.k / state.fitK;
    const { selected, layout, focusTheme, onFrame } = latest.current;
    state.renderer.draw(state.camera, state.size, window.devicePixelRatio || 1, state.colours, {
      pointSize: Math.min(14, Math.max(1.8, 1.8 * Math.sqrt(zoom))),
      focus: focusTheme,
      strokes: strokesFor(state.colours, {
        zoom,
        open: selected >= 0,
        focused: focusTheme >= 0,
        near: (state.links.near?.length ?? 0) > 0,
      }),
    });
    paintText();
    if (selected >= 0 && selected < layout.count) {
      const [x, y] = toScreen(
        state.camera,
        state.size,
        layout.xy[selected * 2],
        layout.xy[selected * 2 + 1],
      );
      onFrame(
        { x, y },
        state.size,
        state.flight != null,
        clearOf(layout, state.camera, selected, state.linked),
      );
    } else {
      onFrame(null, state.size, state.flight != null, null);
    }
    window.clearTimeout(state.settle);
    state.settle = window.setTimeout(report, 300);
    // `report` reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paintText]);

  const invalidate = useCallback(() => {
    if (!view.current.frame) view.current.frame = requestAnimationFrame(draw);
  }, [draw]);

  const setLinks = useCallback(
    (name: LayerName, segments: number[]) => {
      view.current.links[name] = segments;
      view.current.renderer?.links(name, segments);
      invalidate();
    },
    [invalidate],
  );

  /** The links between the memories in view, chosen anew only once the view has come to rest somewhere else. */
  const linkView = useCallback(() => {
    const state = view.current;
    const { camera, size, grid } = state;
    const { layout, states, closest } = latest.current;
    if (!grid || size.width === 0) return;
    const at = `${camera.x} ${camera.y} ${camera.k} ${size.width} ${size.height}`;
    if (state.nearFor === at) return;
    state.nearFor = at;
    const [left, top] = toMap(camera, size, 0, 0);
    const [right, bottom] = toMap(camera, size, size.width, size.height);
    /** Half a view more on every side: what a pan brings in has its links already. */
    const wide = (right - left) / 2;
    const tall = (bottom - top) / 2;
    const segments =
      closest == null
        ? []
        : nearLinks(
            layout,
            closest,
            grid,
            states,
            [left, top, right, bottom],
            [left - wide, top - tall, right + wide, bottom + tall],
            camera.k,
            DENSITY,
          );
    if (segments.length > 0 || (state.links.near?.length ?? 0) > 0) setLinks('near', segments);
  }, [setLinks]);

  /** The shown points in view, nearest to the middle first; `null` when there are more than can be read. */
  function inView(limit: number): number[] | null {
    const { camera, size, grid } = view.current;
    const { layout, states } = latest.current;
    if (!grid) return [];
    const [left, top] = toMap(camera, size, 0, 0);
    const [right, bottom] = toMap(camera, size, size.width, size.height);
    const found: number[] = [];
    let many = false;
    eachIn(grid, [left, top, right, bottom], (p) => {
      if (many || states[p] !== POINT.shown) return;
      const x = layout.xy[p * 2];
      const y = layout.xy[p * 2 + 1];
      if (x < left || x > right || y < top || y > bottom) return;
      found.push(p);
      many = found.length > limit;
    });
    const distance = (p: number) =>
      (layout.xy[p * 2] - camera.x) ** 2 + (layout.xy[p * 2 + 1] - camera.y) ** 2;
    return many ? null : found.sort((a, b) => distance(a) - distance(b));
  }

  /** The point Enter opens: the shown one in view nearest to the middle, once close enough to tell points apart; else -1. */
  function targetNow(): number {
    const { camera, size, fitK, grid } = view.current;
    if (!grid || camera.k / fitK <= 3) return -1;
    const { layout, states } = latest.current;
    const short = Math.min(size.width, size.height) / 2 / camera.k;
    const close = nearest(
      layout,
      grid,
      camera.x,
      camera.y,
      short,
      (p) => states[p] === POINT.shown,
    );
    return close >= 0 ? close : (inView(layout.count)?.[0] ?? -1);
  }

  /** What the middle of the view holds, once nothing moves. */
  function report() {
    const state = view.current;
    const { camera, grid } = state;
    const { layout, onSettle } = latest.current;
    if (!grid || state.flight) return;
    linkView();
    const near = inView(READABLE_POINTS)?.slice(0, NEAR_MAX) ?? [];
    const target = state.keyboard ? targetNow() : -1;
    onSettle(cellAt(layout, camera.x, camera.y), near, target);
    if (target !== state.target) {
      state.target = target;
      invalidate();
    }
  }

  const fly = useCallback(
    (to: Camera) => {
      const state = view.current;
      if (latest.current.reducedMotion) {
        state.flight = null;
        state.camera = to;
      } else {
        state.flight = { from: state.camera, to, start: performance.now() };
      }
      invalidate();
    },
    [invalidate],
  );

  const zoomBy = useCallback(
    (factor: number, sx?: number, sy?: number) => {
      const state = view.current;
      state.flight = null;
      state.camera = zoomAt(
        state.camera,
        state.size,
        sx ?? state.size.width / 2,
        sy ?? state.size.height / 2,
        factor,
        limits(),
      );
      invalidate();
    },
    [invalidate],
  );

  const flyToCircle = useCallback(
    (x: number, y: number, r: number) => fly(frame(circleBox(x, y, r), view.current.size, 1.15)),
    [fly],
  );

  useImperativeHandle(
    ref,
    () => ({
      fit: () => fly(fitAll(latest.current.layout, view.current.size)),
      zoom: (factor) => zoomBy(factor),
      flyToCircle,
      focus: () => host.current?.focus({ preventScroll: true }),
      centre: (index) => {
        const { layout, closest } = latest.current;
        const { camera, fitK } = view.current;
        const k = Math.max(camera.k, openZoom(layout, closest, index, fitK));
        fly({ x: layout.xy[index * 2], y: layout.xy[index * 2 + 1], k });
      },
      show: (index) => {
        const { layout, closest } = latest.current;
        const { camera, fitK, size } = view.current;
        const k = openZoom(layout, closest, index, fitK);
        if (k <= camera.k) return;
        const [sx, sy] = toScreen(camera, size, layout.xy[index * 2], layout.xy[index * 2 + 1]);
        fly(zoomAt(camera, size, sx, sy, k / camera.k, limits()));
      },
      flyToPoint: (index, room = 0) => {
        const { layout, closest } = latest.current;
        const { camera, fitK, size } = view.current;
        const k = Math.max(camera.k, fitK * 40, openZoom(layout, closest, index, fitK));
        /** Where the point lands across the view: the middle of what the room leaves, never past the middle nor against the edge. */
        const across = Math.max(48, Math.min(size.width / 2, (size.width - room) / 2));
        fly({
          x: layout.xy[index * 2] + (size.width / 2 - across) / k,
          y: layout.xy[index * 2 + 1],
          k,
        });
      },
    }),
    [fly, flyToCircle, zoomBy],
  );

  /** The card, the colours and the size: made once, read again when the theme or the box changes. */
  useEffect(() => {
    const element = host.current;
    const canvas = glCanvas.current;
    const text = textCanvas.current;
    if (!element || !canvas || !text) return;
    const state = view.current;
    state.renderer = createRenderer(canvas);
    if (!state.renderer) {
      latest.current.onUnsupported();
      return;
    }
    /** The card can be taken away (a GPU reset, a phone in the background): kept from being lost for good, and drawn anew when it returns. */
    const lost = (event: Event) => {
      event.preventDefault();
      state.renderer = null;
    };
    const restored = () => {
      state.renderer = createRenderer(canvas);
      if (!state.renderer) {
        latest.current.onUnsupported();
        return;
      }
      state.renderer.load(latest.current.layout);
      state.renderer.states(latest.current.states);
      for (const name of [...UNDER, ...OVER]) state.renderer.links(name, state.links[name] ?? []);
      invalidate();
    };
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', restored);
    const readTheme = () => {
      const style = getComputedStyle(element);
      const series = Array.from({ length: SERIES_TOKENS }, (_, i) =>
        rgb(style, `--series-${i + 1}`),
      );
      state.colours = {
        series: TINTS.flatMap(({ towards, share }) => {
          if (towards == null) return series;
          const to = rgb(style, towards);
          return series.map((from) => from.map((v, i) => v + (to[i] - v) * share) as Rgb);
        }),
        grey: rgb(style, '--text-tertiary'),
        link: rgb(style, '--text-secondary'),
        ink: rgb(style, '--text-primary'),
        ground: rgb(style, '--surface-secondary'),
      };
      state.ink = {
        text: style.getPropertyValue('--text-primary').trim(),
        halo: style.getPropertyValue('--surface-secondary').trim(),
        font: style.fontFamily,
      };
      state.ease = bezierEasing(style.getPropertyValue('--motion-panel-ease').trim());
      invalidate();
    };
    const resize = () => {
      const { width, height } = element.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const first = state.size.width === 0;
      state.size = { width, height };
      for (const one of [canvas, text]) {
        one.width = Math.round(width * ratio);
        one.height = Math.round(height * ratio);
      }
      const whole = fitAll(latest.current.layout, state.size);
      state.fitK = whole.k;
      if (first) state.camera = whole;
      invalidate();
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = element.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY * 0.0015), event.clientX - box.left, event.clientY - box.top);
    };
    readTheme();
    const watcher = new MutationObserver(readTheme);
    watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    element.addEventListener('wheel', wheel, { passive: false });
    resize();
    return () => {
      watcher.disconnect();
      observer.disconnect();
      element.removeEventListener('wheel', wheel);
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
      cancelAnimationFrame(state.frame);
      window.clearTimeout(state.settle);
      state.frame = 0;
      state.renderer?.dispose();
      state.renderer = null;
    };
  }, [invalidate, zoomBy]);

  const { layout, states, selected, neighbours, closest, focusTheme, snippets } = props;

  useEffect(() => {
    const state = view.current;
    state.renderer?.load(layout);
    state.grid = buildGrid(layout);
    state.byCount = layout.cells
      .map((_, i) => i)
      .sort((a, b) => layout.cells[b][5] - layout.cells[a][5]);
    state.fitK = fitAll(layout, state.size).k;
    invalidate();
  }, [layout, invalidate]);

  useEffect(() => {
    view.current.renderer?.states(states);
    invalidate();
  }, [layout, states, invalidate]);

  /** From far: the strongest links between themes and between projects. */
  useEffect(() => {
    const far = farLinks(layout, states, DENSITY);
    setLinks('projects', far.projects);
    setLinks('themes', far.themes);
  }, [layout, states, setLinks]);

  useEffect(() => {
    setLinks('focus', focusTheme >= 0 ? themeLinks(layout, states, focusTheme) : []);
  }, [layout, states, focusTheme, setLinks]);

  /** The open memory's own links, over the points, on a band of the ground so that they are followed through them. */
  useEffect(() => {
    const open = selected >= 0 && selected < layout.count;
    view.current.linked = open ? linkedTo(layout.count, closest, selected, neighbours) : [];
    const segments = openLinks(layout, states, selected, view.current.linked);
    setLinks('halo', segments);
    setLinks('open', segments);
  }, [layout, states, selected, neighbours, closest, setLinks]);

  useEffect(() => {
    view.current.nearFor = '';
    linkView();
  }, [layout, states, closest, linkView]);

  useEffect(() => invalidate(), [snippets, invalidate]);

  /** A tap or Enter at a place of the view: into a theme or project while they are small on screen, else the point under it. */
  const open = (sx: number, sy: number, byKeyboard: boolean): 'point' | 'disc' | null => {
    const { camera, size, fitK, grid } = view.current;
    if (!grid) return null;
    const [x, y] = toMap(camera, size, sx, sy);
    const point = nearest(layout, grid, x, y, 16 / camera.k, (p) => states[p] === POINT.shown);
    const cell = cellAt(layout, x, y);
    const short = Math.min(size.width, size.height);
    const zoomed = camera.k / fitK > 3;
    if (point >= 0 && zoomed) {
      latest.current.onSelect(point, byKeyboard);
      return 'point';
    }
    const project = projectAt(layout, x, y);
    if (project >= 0 && layout.projects[project].r * camera.k < short * 0.35) {
      const { x: px, y: py, r } = layout.projects[project];
      latest.current.onFocusTheme(-1);
      flyToCircle(px, py, r);
    } else if (cell >= 0 && layout.cells[cell][4] * camera.k < short * 0.35) {
      const [, theme, cx, cy, r] = layout.cells[cell];
      latest.current.onFocusTheme(theme);
      flyToCircle(cx, cy, r);
    } else if (point >= 0) {
      latest.current.onSelect(point, byKeyboard);
      return 'point';
    } else {
      return null;
    }
    return 'disc';
  };

  const at = (event: PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const state = view.current;
    state.flight = null;
    state.keyboard = false;
    const point = at(event);
    state.pointers.set(event.pointerId, point);
    state.press =
      state.pointers.size === 1 ? { ...point, at: event.timeStamp, moved: false } : null;
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = view.current;
    const before = state.pointers.get(event.pointerId);
    if (!before) return;
    const now = at(event);
    const others = [...state.pointers].filter(([id]) => id !== event.pointerId);
    state.pointers.set(event.pointerId, now);
    if (state.press && Math.hypot(now.x - state.press.x, now.y - state.press.y) > 8) {
      state.press.moved = true;
    }
    let dx = now.x - before.x;
    let dy = now.y - before.y;
    if (others.length > 0) {
      const [, other] = others[0];
      const was = Math.hypot(before.x - other.x, before.y - other.y);
      const is = Math.hypot(now.x - other.x, now.y - other.y);
      if (was > 0) zoomBy(is / was, (now.x + other.x) / 2, (now.y + other.y) / 2);
      // Two fingers move the map by the movement of their middle.
      dx /= 2;
      dy /= 2;
    }
    state.camera = {
      ...state.camera,
      x: state.camera.x - dx / state.camera.k,
      y: state.camera.y - dy / state.camera.k,
    };
    invalidate();
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = view.current;
    if (!state.pointers.delete(event.pointerId)) return;
    const press = state.press;
    state.press = null;
    if (event.type === 'pointerup' && press && !press.moved && event.timeStamp - press.at < 600) {
      if (open(press.x, press.y, false) !== 'point') latest.current.onBackground();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const state = view.current;
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    state.keyboard = true;
    if (pan[event.key]) {
      state.flight = null;
      state.camera = {
        ...state.camera,
        x: state.camera.x + (pan[event.key][0] * 80) / state.camera.k,
        y: state.camera.y + (pan[event.key][1] * 80) / state.camera.k,
      };
      invalidate();
    } else if (event.key === '+' || event.key === '=') {
      zoomBy(1.5);
    } else if (event.key === '-') {
      zoomBy(1 / 1.5);
    } else if (event.key === '0' || event.key === 'Backspace') {
      latest.current.onFocusTheme(-1);
      fly(fitAll(layout, state.size));
    } else if (event.key === 'Enter') {
      const target = targetNow();
      if (target >= 0) {
        latest.current.onSelect(target, true);
      } else if (!open(state.size.width / 2, state.size.height / 2, true) && state.grid) {
        // Nothing in the middle: fly into the disc of the nearest point, wherever it is.
        const [first] = inView(layout.count) ?? [];
        if (first !== undefined) {
          const [, theme, cx, cy, r] = layout.cells[layout.cell[first]];
          latest.current.onFocusTheme(theme);
          flyToCircle(cx, cy, r);
        }
      }
    } else {
      return;
    }
    event.preventDefault();
  };

  return (
    <div
      ref={host}
      role="application"
      aria-label={props.label}
      aria-describedby={hintId}
      tabIndex={0}
      data-testid="memory-map-canvas"
      className="focus-visible:ring-text-primary absolute inset-0 cursor-grab touch-none overflow-hidden select-none focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset active:cursor-grabbing"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
    >
      <span id={hintId} className="sr-only">
        {props.keysHint}
      </span>
      <canvas ref={glCanvas} className="absolute inset-0 h-full w-full" aria-hidden="true" />
      <canvas ref={textCanvas} className="absolute inset-0 h-full w-full" aria-hidden="true" />
    </div>
  );
});

export default MapCanvas;
