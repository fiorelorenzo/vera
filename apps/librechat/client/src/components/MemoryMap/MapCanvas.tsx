import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { motion } from '~/utils/motion';
import { cn } from '~/utils';
import { bezierEasing } from './easing';
import { drawScene, hitTest, readPalette } from './draw';
import type { DrawState, Palette } from './draw';
import { centreCamera, fitCamera, neighbour, zoomCamera } from './layout';
import type { Camera } from './layout';
import type { Scene, SceneNode } from './scene';

/** How far from the fitted view the camera may go: a node is never smaller than a speck nor an island larger than the whole view. */
const ZOOM_OUT = 0.5;
const ZOOM_IN = 14;
/** Zooming in past this many times the fitted view, on a node, goes into it; zooming out past `LEAVE_AT` goes up a level. */
const ENTER_AT = 3.4;
const LEAVE_AT = 0.56;
/** Wheel clicks after a change of level are ignored for this long, so a trackpad's tail does not carry on through the next level. */
const SETTLE_MS = 450;
const BUTTON_STEP = 1.4;
const KEY_PAN = 90;
const DRAG_SLOP = 5;

const controlClass = cn(
  'inline-flex h-11 items-center justify-center gap-2 bg-surface-primary px-3 text-sm text-text-primary transition-colors duration-motion-fast',
  'hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-text-primary',
);

type Animation = { start: number; scaleFrom: number };

export type MapCanvasProps = {
  scene: Scene;
  /** Changes when the scene is another level or another subject: the camera is fitted again and the change is drawn. */
  sceneKey: string;
  label: string;
  /** Which way the change of level goes, for the zoom that draws it; `null` is a change with none (the first view). */
  direction: 'in' | 'out' | null;
  selectedKey: string | null;
  /** A node to bring to the middle and put the keyboard on (a search result), once per `nonce`. */
  reveal: { key: string; nonce: number } | null;
  reducedMotion: boolean;
  onOpen: (node: SceneNode) => void;
  onUp: (() => void) | null;
};

/**
 * The map: one canvas, drawn on demand (a frame is drawn only when something moved), with the camera, pointer, pinch, wheel and keyboard on it.
 * Arrow keys walk from node to node, Enter opens, plus and minus zoom, zero fits, Backspace goes up a level. Every node is also in the list the page
 * offers beside it, and the node the keyboard is on is spoken.
 */
export default function MapCanvas({
  scene,
  sceneKey,
  label,
  direction,
  selectedKey,
  reveal,
  reducedMotion,
  onOpen,
  onUp,
}: MapCanvasProps) {
  const localize = useLocalize();
  const helpId = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const camera = useRef<Camera>({ x: 0, y: 0, k: 1 });
  const fitted = useRef<Camera>({ x: 0, y: 0, k: 1 });
  const size = useRef({ width: 0, height: 0, ratio: 1 });
  const moved = useRef(false);
  const hover = useRef<string | null>(null);
  const focus = useRef<string | null>(null);
  const palette = useRef<Palette | null>(null);
  const frame = useRef(0);
  const animation = useRef<Animation | null>(null);
  const changedAt = useRef(0);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ x: number; y: number; travelled: number } | null>(null);
  const [tip, setTip] = useState<{ node: SceneNode; x: number; y: number } | null>(null);
  const [spoken, setSpoken] = useState('');
  const sceneRef = useRef(scene);
  const selectedRef = useRef(selectedKey);
  const callbacks = useRef({ onOpen, onUp });
  callbacks.current = { onOpen, onUp };
  const reduced = useRef(reducedMotion);
  reduced.current = reducedMotion;

  /** The most weighty first: the order labels are tried in. */
  const order = useMemo(
    () =>
      scene.nodes.map((_, at) => at).sort((a, b) => scene.nodes[b].weight - scene.nodes[a].weight),
    [scene],
  );
  const orderRef = useRef(order);

  const draw = useCallback((now: number) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const current = palette.current;
    if (canvas == null || ctx == null || current == null || size.current.width === 0) return false;
    const { width, height, ratio } = size.current;
    let view = camera.current;
    let alpha = 1;
    let running = false;
    const active = animation.current;
    if (active != null) {
      const ease = bezierEasing(motion.panelEasing);
      const progress = Math.min((now - active.start) / motion.enterMs, 1);
      const eased = ease(progress);
      view = zoomCamera(
        camera.current,
        width / 2,
        height / 2,
        active.scaleFrom + (1 - active.scaleFrom) * eased,
        0,
        Infinity,
      );
      alpha = eased;
      running = progress < 1;
      if (!running) animation.current = null;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const state: DrawState = {
      hover: hover.current,
      focus: focus.current,
      selected: selectedRef.current,
      alpha,
    };
    drawScene(
      ctx,
      sceneRef.current,
      { width, height, camera: view },
      state,
      current,
      orderRef.current,
    );
    return running;
  }, []);

  const schedule = useCallback(() => {
    if (frame.current !== 0) return;
    frame.current = requestAnimationFrame((now) => {
      frame.current = 0;
      if (draw(now)) schedule();
    });
  }, [draw]);

  const refit = useCallback(() => {
    const { width, height } = size.current;
    if (width === 0) return;
    fitted.current = fitCamera(sceneRef.current.bounds, width, height);
    camera.current = fitted.current;
  }, []);

  /** The palette is read again whenever the theme's class changes on the root, never per frame. */
  useEffect(() => {
    const read = () => {
      if (hostRef.current) {
        palette.current = readPalette(hostRef.current);
        schedule();
      }
    };
    read();
    const watcher = new MutationObserver(read);
    watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => watcher.disconnect();
  }, [schedule]);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (host == null || canvas == null) return undefined;
    const measure = () => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      const ratio = window.devicePixelRatio || 1;
      const first = size.current.width === 0;
      size.current = { width, height, ratio };
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      if (first || !moved.current) refit();
      schedule();
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(host);
    return () => {
      watcher.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [refit, schedule]);

  /** Another scene: fitted again, the keyboard back on the heaviest node (or the one open), and the change drawn as a zoom unless motion is reduced. */
  useEffect(() => {
    sceneRef.current = scene;
    orderRef.current = order;
    moved.current = false;
    hover.current = null;
    setTip(null);
    focus.current = null;
    refit();
    changedAt.current = performance.now();
    if (direction != null && !reduced.current) {
      animation.current = {
        start: performance.now(),
        scaleFrom: direction === 'in' ? 0.72 : 1.35,
      };
    } else {
      animation.current = null;
    }
    schedule();
    // The scene is the whole input: the other values are read at the time it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneKey, scene]);

  useEffect(() => {
    selectedRef.current = selectedKey;
    schedule();
  }, [selectedKey, schedule]);

  /** A search result: that node to the middle, the keyboard on it. */
  useEffect(() => {
    if (reveal == null) return;
    const node = sceneRef.current.nodes.find((one) => one.key === reveal.key);
    const { width, height } = size.current;
    if (node == null || width === 0) return;
    focus.current = node.key;
    camera.current = centreCamera(camera.current, node.x, node.y, width, height);
    moved.current = true;
    setSpoken(`${node.label}. ${node.detail}`);
    schedule();
    // `nonce` is what says a result was picked, again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce]);

  const zoomAround = useCallback(
    (px: number, py: number, factor: number) => {
      const base = fitted.current.k;
      camera.current = zoomCamera(camera.current, px, py, factor, base * ZOOM_OUT, base * ZOOM_IN);
      moved.current = true;
      schedule();
    },
    [schedule],
  );

  /** Past the zoom that means "go in" (or out) the level changes, once, and the wheel then rests while it does. */
  const crossesLevel = useCallback((px: number, py: number): boolean => {
    if (performance.now() - changedAt.current < SETTLE_MS) return false;
    const ratio = camera.current.k / fitted.current.k;
    if (ratio >= ENTER_AT) {
      const node = hitTest(sceneRef.current, camera.current, px, py);
      if (node != null && node.kind !== 'memory' && node.kind !== 'centre') {
        callbacks.current.onOpen(node);
        return true;
      }
    } else if (ratio <= LEAVE_AT && callbacks.current.onUp != null) {
      callbacks.current.onUp();
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas == null) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (performance.now() - changedAt.current < SETTLE_MS) return;
      const rect = canvas.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const lines = event.deltaMode === 1 ? 16 : 1;
      const speed = event.ctrlKey ? 0.01 : 0.0016;
      zoomAround(px, py, Math.exp(-event.deltaY * lines * speed));
      crossesLevel(px, py);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [zoomAround, crossesLevel]);

  const local = (event: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  };

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const at = local(event);
    pointers.current.set(event.pointerId, at);
    canvasRef.current?.setPointerCapture(event.pointerId);
    drag.current = { x: at.x, y: at.y, travelled: 0 };
  };

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const at = local(event);
    const known = pointers.current.get(event.pointerId);
    if (known == null) {
      const node = hitTest(sceneRef.current, camera.current, at.x, at.y);
      const key = node?.key ?? null;
      if (key !== hover.current) {
        hover.current = key;
        setTip(node ? { node, x: at.x, y: at.y } : null);
        if (canvasRef.current) canvasRef.current.style.cursor = node ? 'pointer' : 'grab';
        schedule();
      }
      return;
    }
    if (pointers.current.size >= 2) {
      const [first, second] = [...pointers.current.values()];
      const before = Math.hypot(first.x - second.x, first.y - second.y);
      const midBefore = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      pointers.current.set(event.pointerId, at);
      const [a, b] = [...pointers.current.values()];
      const after = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (before > 0 && after > 0) {
        zoomAround(mid.x, mid.y, after / before);
      }
      camera.current = {
        ...camera.current,
        x: camera.current.x + mid.x - midBefore.x,
        y: camera.current.y + mid.y - midBefore.y,
      };
      if (drag.current) drag.current.travelled = DRAG_SLOP + 1;
      schedule();
      return;
    }
    const start = drag.current;
    if (start == null) return;
    const dx = at.x - known.x;
    const dy = at.y - known.y;
    start.travelled += Math.abs(dx) + Math.abs(dy);
    pointers.current.set(event.pointerId, at);
    if (start.travelled > DRAG_SLOP) {
      camera.current = { ...camera.current, x: camera.current.x + dx, y: camera.current.y + dy };
      moved.current = true;
      if (hover.current != null) {
        hover.current = null;
        setTip(null);
      }
      schedule();
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const at = local(event);
    const start = drag.current;
    const wasOne = pointers.current.size === 1;
    pointers.current.delete(event.pointerId);
    if (pointers.current.size === 0) drag.current = null;
    if (start != null && wasOne && start.travelled <= DRAG_SLOP && event.type === 'pointerup') {
      const node = hitTest(sceneRef.current, camera.current, at.x, at.y);
      if (node != null) {
        focus.current = node.key;
        callbacks.current.onOpen(node);
        schedule();
      }
    }
  };

  const onPointerLeave = () => {
    if (hover.current != null && pointers.current.size === 0) {
      hover.current = null;
      setTip(null);
      schedule();
    }
  };

  const keepInView = (node: SceneNode) => {
    const { width, height } = size.current;
    const sx = camera.current.x + node.x * camera.current.k;
    const sy = camera.current.y + node.y * camera.current.k;
    const margin = 48;
    if (sx < margin || sx > width - margin || sy < margin || sy > height - margin) {
      camera.current = centreCamera(camera.current, node.x, node.y, width, height);
      moved.current = true;
    }
  };

  const moveFocus = (node: SceneNode | null) => {
    if (node == null) return;
    focus.current = node.key;
    keepInView(node);
    setSpoken(node.detail ? `${node.label}. ${node.detail}` : node.label);
    schedule();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    /** The zoom buttons inside have their own keys. */
    if (event.target !== event.currentTarget) return;
    const { nodes } = sceneRef.current;
    const { width, height } = size.current;
    const current = nodes.find((node) => node.key === focus.current) ?? null;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    if (Object.hasOwn(arrows, event.key)) {
      event.preventDefault();
      const [dx, dy] = arrows[event.key];
      if (event.shiftKey) {
        camera.current = {
          ...camera.current,
          x: camera.current.x - dx * KEY_PAN,
          y: camera.current.y - dy * KEY_PAN,
        };
        moved.current = true;
        schedule();
      } else if (current == null) {
        moveFocus(nodes[orderRef.current[0]] ?? null);
      } else {
        moveFocus(neighbour(nodes, current, dx, dy));
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const target = current ?? nodes[orderRef.current[0]];
      if (target != null) {
        focus.current = target.key;
        callbacks.current.onOpen(target);
      }
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomAround(width / 2, height / 2, BUTTON_STEP);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomAround(width / 2, height / 2, 1 / BUTTON_STEP);
    } else if (event.key === '0') {
      event.preventDefault();
      refit();
      moved.current = false;
      schedule();
    } else if (event.key === 'Backspace' && callbacks.current.onUp != null) {
      event.preventDefault();
      callbacks.current.onUp();
    }
  };

  const onFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (focus.current == null) {
      const first = sceneRef.current.nodes[orderRef.current[0]];
      if (first != null) {
        focus.current = first.key;
        setSpoken(first.detail ? `${first.label}. ${first.detail}` : first.label);
      }
    }
    schedule();
  };

  const onBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    focus.current = null;
    schedule();
  };

  const centre = () => ({ x: size.current.width / 2, y: size.current.height / 2 });

  return (
    <div
      ref={hostRef}
      role="application"
      aria-label={label}
      aria-describedby={helpId}
      tabIndex={0}
      data-testid="memory-map-host"
      className="focus-visible:ring-text-primary relative h-full min-h-[22rem] w-full overflow-hidden rounded-xl focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        data-testid="memory-map-canvas"
        data-level={scene.level}
        data-nodes={scene.nodes.length}
        className="absolute inset-0 h-full w-full cursor-grab touch-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
      />
      <p id={helpId} className="sr-only">
        {localize('com_memory_map_keys')}
      </p>
      <p role="status" aria-live="polite" className="sr-only" data-testid="memory-map-spoken">
        {spoken}
      </p>
      {tip != null ? (
        <div
          aria-hidden="true"
          data-testid="memory-map-tip"
          className="border-border-medium bg-surface-primary text-text-primary pointer-events-none absolute z-10 max-w-64 rounded-lg border px-3 py-2 text-xs"
          style={{
            left: Math.min(tip.x + 14, Math.max(size.current.width - 260, 8)),
            top: Math.min(tip.y + 14, Math.max(size.current.height - 80, 8)),
          }}
        >
          <p className="font-semibold break-words">{tip.node.label}</p>
          {tip.node.detail ? <p className="text-text-secondary mt-0.5">{tip.node.detail}</p> : null}
        </div>
      ) : null}
      <div
        role="group"
        aria-label={localize('com_memory_map_zoom')}
        className="divide-border-medium border-border-medium absolute right-3 bottom-3 flex divide-x overflow-hidden rounded-lg border"
      >
        <button
          type="button"
          className={controlClass}
          aria-label={localize('com_memory_map_zoom_in')}
          data-testid="memory-map-zoom-in"
          onClick={() => zoomAround(centre().x, centre().y, BUTTON_STEP)}
        >
          <Plus className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          className={controlClass}
          aria-label={localize('com_memory_map_zoom_out')}
          data-testid="memory-map-zoom-out"
          onClick={() => zoomAround(centre().x, centre().y, 1 / BUTTON_STEP)}
        >
          <Minus className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          className={controlClass}
          data-testid="memory-map-fit"
          onClick={() => {
            refit();
            moved.current = false;
            schedule();
          }}
        >
          <Maximize2 className="size-4" aria-hidden="true" />
          {localize('com_memory_map_fit')}
        </button>
      </div>
    </div>
  );
}
