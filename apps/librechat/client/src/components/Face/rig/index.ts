/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The rig, loaded apart from the first page (`../loadRig.ts`), and its one clock for every face on it:
 * - one `requestAnimationFrame` loop, running only while a face on screen moves and the tab is shown;
 * - a face off screen does no work and is not prepared; at most `WARM` faces are prepared in a frame;
 * - a still face (asked for, or under `prefers-reduced-motion`) is drawn once per change; when many change at once (a grid of them
 *   scrolling into view, a new style) a frame draws what fits in `STILL_MS` and the rest follow in the next ones;
 * - a change of the theme, of the pixel ratio, of a face's size or of the motion setting is drawn again;
 * - on the first send the empty page's face flies to the face of the answer (`depart`).
 */
import { breakRig } from '../loadRig';
import type { FaceExpression, FaceStyle } from '../ids';
import type { Character } from './types';
import type { FaceLook } from '../look';
import { characterOf } from './variant';
import { Puppet } from './puppet';

export interface FaceOptions {
  look: FaceLook;
  faceStyle: FaceStyle;
  expression: FaceExpression;
  /** Rests in the pose of its expression, with nothing moving. */
  still?: boolean;
  /** The voice the work is handed to, shown while the face asks. */
  mate?: FaceLook;
  /** The empty page's face: where a flight starts. */
  home?: boolean;
  /** The face of the answer being written: where a flight lands. */
  arrive?: boolean;
  /** Starts from the rest pose, so its first state rises into place. */
  fresh?: boolean;
}

export interface FaceHandle {
  update(options: FaceOptions): void;
  poke(): void;
  dispose(): void;
}

/** Faces prepared in one frame. */
const WARM = 6;
/** What still faces may take of one frame; what does not fit waits for the next. */
const STILL_MS = 6;
const FRAME_MS = 16;
/** A face smaller than this at rest is drawn every other frame. */
const SMALL_REST_PX = 150;
/** How long a flight waits for the answer's face before it gives up. */
const LANDING_MS = 1500;
/** The longest the words under a flight stay hidden, whatever the face it flies to does. */
const VEILED_MS = 900;
const MAX_RATIO = 3;

interface Member {
  canvas: HTMLCanvasElement;
  options: FaceOptions;
  puppet: Puppet;
  mate?: Character;
  visible: boolean;
  /** Not yet prepared. */
  cold: boolean;
  /** Drawn on the last frame of a small face at rest. */
  drawn: boolean;
  /** A still face whose canvas already holds its picture: seeing it again draws nothing. */
  painted: boolean;
  /** Its side in CSS pixels, as last measured. */
  size: number;
}

interface Flight {
  canvas: HTMLCanvasElement;
  from: Member;
  puppet: Puppet;
  target: Member | null;
  /** The words of the answer the face lands on, unseen until it has: it flies across them. */
  veiled: HTMLElement[];
  /** Left, top and side, in viewport pixels. */
  at: [number, number, number];
  since: number;
  /** When the words were first hidden; 0 before. */
  veiledAt: number;
}

const members = new Map<HTMLCanvasElement, Member>();
let frame = 0;
let last = 0;
let seeds = 0;
let home: Member | null = null;
let flight: Flight | null = null;

let calm: MediaQueryList | undefined;
let sight: IntersectionObserver | undefined;
let sizes: ResizeObserver | undefined;
let dark = false;
let started = false;
/** Still faces waiting for a frame, what the current one has spent on them and when it began. */
const waiting = new Set<Member>();
let stillFrame = 0;
let stillSince = -FRAME_MS;
let stillSpent = 0;

const reduced = () => calm?.matches === true;
const isStill = (m: Member) => m.options.still === true || reduced();
const ratio = () => Math.min(MAX_RATIO, window.devicePixelRatio || 1);
/** The app's own theme class, which the person's choice sets whatever the system says. */
const darkTheme = () => document.documentElement.classList.contains('dark');

function paint(m: Member) {
  if (m.size <= 0) {
    m.size = m.canvas.clientWidth;
  }
  if (m.size <= 0) {
    return;
  }
  if (!m.puppet.paint(m.canvas, m.size, ratio(), dark, m.mate)) {
    breakRig();
    return;
  }
  m.canvas.dataset.ready = 'true';
}

function drawStill(m: Member) {
  m.puppet.settle();
  m.cold = false;
  paint(m);
  m.painted = m.size > 0;
}

/** Draws a still face now, or in a later frame when this one has drawn its share. */
function drawStillSoon(m: Member) {
  const now = performance.now();
  if (now - stillSince >= FRAME_MS) {
    stillSince = now;
    stillSpent = 0;
  }
  if (stillSpent >= STILL_MS) {
    waiting.add(m);
    stillFrame ||= requestAnimationFrame(drawWaiting);
    return;
  }
  drawStill(m);
  stillSpent += performance.now() - now;
}

function drawWaiting() {
  stillFrame = 0;
  const from = performance.now();
  for (const m of waiting) {
    waiting.delete(m);
    /* One that left the screen or started moving is drawn by what sees it next. */
    if (m.visible && isStill(m)) {
      drawStill(m);
      if (performance.now() - from >= STILL_MS) {
        break;
      }
    }
  }
  stillSince = from;
  stillSpent = STILL_MS;
  if (waiting.size > 0) {
    stillFrame = requestAnimationFrame(drawWaiting);
  }
}

function moving(): boolean {
  if (flight) {
    return true;
  }
  for (const m of members.values()) {
    if (m.visible && !isStill(m)) {
      return true;
    }
  }
  return false;
}

function wake() {
  if (frame || document.hidden || !moving()) {
    return;
  }
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function sleep() {
  if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

/** Every face on screen drawn again after the theme, the pixel ratio or the motion setting changed. */
function redraw() {
  for (const m of members.values()) {
    m.painted = false;
    if (!m.visible) {
      continue;
    }
    if (isStill(m)) {
      drawStillSoon(m);
    } else if (!m.cold) {
      paint(m);
    }
  }
  wake();
}

function tick(now: number) {
  frame = 0;
  const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
  last = now;
  let warm = WARM;
  for (const m of members.values()) {
    if (!m.visible || isStill(m) || flight?.target === m) {
      continue;
    }
    if (m.cold) {
      if (warm-- < 1) {
        continue;
      }
      m.cold = false;
      if (!m.options.fresh) {
        m.puppet.settle(0);
      }
      m.puppet.step(dt);
    } else {
      m.puppet.step(dt);
      const resting = m.puppet.state === 'idle' || m.puppet.state === 'asleep';
      if (resting && m.size < SMALL_REST_PX && (m.drawn = !m.drawn)) {
        continue;
      }
    }
    paint(m);
  }
  if (flight) {
    fly(flight, dt, now);
  }
  if (moving()) {
    frame = requestAnimationFrame(tick);
  }
}

function place(f: Flight) {
  const [x, y, side] = f.at;
  const s = f.canvas.style;
  s.width = s.height = `${side}px`;
  s.transform = `translate(${x}px, ${y}px)`;
  f.puppet.paint(f.canvas, side, ratio(), dark);
}

function fly(f: Flight, dt: number, now: number) {
  f.puppet.step(dt);
  const target = f.target;
  if (!target) {
    if (now - f.since > LANDING_MS) {
      abandon(f);
    } else {
      place(f);
    }
    return;
  }
  const box = target.canvas.getBoundingClientRect();
  const goal = [box.left, box.top, box.width];
  const ease = 1 - Math.exp(-dt * 9);
  for (let i = 0; i < 3; i++) {
    f.at[i] += (goal[i] - f.at[i]) * ease;
  }
  if (now - f.veiledAt > VEILED_MS || goal.every((value, i) => Math.abs(value - f.at[i]) < 0.6)) {
    land(f, target);
    return;
  }
  place(f);
}

/** The flying face becomes the answer's: same springs, no cut. */
function land(f: Flight, target: Member) {
  flight = null;
  f.canvas.remove();
  target.puppet = f.puppet;
  target.puppet.character = characterOf(target.options.look);
  target.puppet.style = target.options.faceStyle;
  target.puppet.rest(target.options.expression);
  target.cold = false;
  target.canvas.style.visibility = '';
  unveil(f);
  if (isStill(target)) {
    drawStill(target);
  } else {
    paint(target);
  }
}

function abandon(f: Flight) {
  flight = null;
  f.canvas.remove();
  f.from.canvas.style.visibility = '';
  unveil(f);
}

/** Hides what stands with the face's slot: the voice's name and what is under it. */
function veil(f: Flight, canvas: HTMLCanvasElement) {
  const header = canvas.closest('h2');
  const words = header?.parentElement?.querySelectorAll<HTMLElement>(
    ':scope > h2 > :not([data-author-icon]), :scope > :not(h2)',
  );
  f.veiled = words ? Array.from(words) : [];
  for (const element of f.veiled) {
    element.style.opacity = '0';
  }
}

function unveil(f: Flight) {
  for (const element of f.veiled) {
    element.style.transition = 'opacity 200ms';
    element.style.opacity = '';
  }
  f.veiled = [];
}

/** Sends the empty page's face towards the answer about to be written. It measures and returns: the send never waits for it. */
export function depart() {
  const from = home;
  if (!from || flight || reduced() || isStill(from) || !from.visible) {
    return;
  }
  const box = from.canvas.getBoundingClientRect();
  if (box.width <= 0) {
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.dataset.testid = 'face-flight';
  canvas.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:60';
  const puppet = from.puppet;
  from.puppet = puppetFor(from.options);
  from.canvas.style.visibility = 'hidden';
  puppet.rest('thinking');
  flight = {
    canvas,
    from,
    puppet,
    target: null,
    veiled: [],
    at: [box.left, box.top, box.width],
    since: performance.now(),
    veiledAt: 0,
  };
  document.body.appendChild(canvas);
  place(flight);
  wake();
}

function landingOn(m: Member) {
  if (!flight || flight.target || !m.options.arrive || isStill(m)) {
    return;
  }
  flight.target = m;
  flight.puppet.rest(m.options.expression);
  m.canvas.style.visibility = 'hidden';
  flight.veiledAt ||= performance.now();
  veil(flight, m.canvas);
}

function puppetFor({ look, faceStyle, expression }: FaceOptions): Puppet {
  seeds += 1;
  return new Puppet(characterOf(look), faceStyle, expression, seeds * 7919);
}

/** Whether the character is drawn with glasses when its voice says nothing. */
export const wearsGlasses = (character: FaceLook['character']): boolean =>
  characterOf({ character }).glasses != null;

function sighted(entries: IntersectionObserverEntry[]) {
  for (const entry of entries) {
    const m = members.get(entry.target as HTMLCanvasElement);
    if (!m) {
      continue;
    }
    m.visible = entry.isIntersecting;
    if (m.visible && isStill(m) && !m.painted) {
      drawStillSoon(m);
    }
  }
  wake();
}

function resized(entries: ResizeObserverEntry[]) {
  for (const entry of entries) {
    const m = members.get(entry.target as HTMLCanvasElement);
    const size = entry.contentRect.width;
    if (!m || size === m.size) {
      continue;
    }
    m.size = size;
    m.painted = false;
    if (!m.visible) {
      continue;
    }
    if (isStill(m)) {
      drawStillSoon(m);
    } else if (!m.cold) {
      paint(m);
    }
  }
}

function watchRatio() {
  window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`).addEventListener?.(
    'change',
    () => {
      redraw();
      watchRatio();
    },
    { once: true },
  );
}

/** The page's signals, listened to once, when the first face mounts. */
function start() {
  if (started) {
    return;
  }
  started = true;
  calm = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  calm?.addEventListener?.('change', () => {
    if (flight) {
      const f = flight;
      if (f.target) {
        land(f, f.target);
      } else {
        abandon(f);
      }
    }
    redraw();
  });
  dark = darkTheme();
  new MutationObserver(() => {
    if (darkTheme() !== dark) {
      dark = !dark;
      redraw();
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', () => (document.hidden ? sleep() : wake()));
  if (typeof IntersectionObserver !== 'undefined') {
    sight = new IntersectionObserver(sighted, { rootMargin: '60px' });
  }
  if (typeof ResizeObserver !== 'undefined') {
    sizes = new ResizeObserver(resized);
  }
  watchRatio();
}

const sameLook = (a?: FaceLook, b?: FaceLook) =>
  a?.character === b?.character &&
  a?.color === b?.color &&
  a?.accessory === b?.accessory &&
  a?.glasses === b?.glasses;

export function mountFace(canvas: HTMLCanvasElement, options: FaceOptions): FaceHandle {
  start();
  const m: Member = {
    canvas,
    options,
    puppet: puppetFor(options),
    mate: options.mate && characterOf(options.mate),
    visible: sight === undefined,
    cold: true,
    drawn: false,
    painted: false,
    size: 0,
  };
  members.set(canvas, m);
  if (options.home) {
    home = m;
  }
  landingOn(m);
  sight?.observe(canvas);
  sizes?.observe(canvas);
  if (m.visible && isStill(m)) {
    drawStillSoon(m);
  }
  wake();

  return {
    update(next: FaceOptions) {
      const before = m.options;
      m.options = next;
      const redrawn =
        !sameLook(before.look, next.look) ||
        before.faceStyle !== next.faceStyle ||
        !sameLook(before.mate, next.mate);
      if (!sameLook(before.look, next.look)) {
        m.puppet.character = characterOf(next.look);
      }
      m.puppet.style = next.faceStyle;
      m.mate = next.mate && characterOf(next.mate);
      if (next.home) {
        home = m;
      } else if (home === m) {
        home = null;
      }
      if (flight?.target === m) {
        flight.puppet.rest(next.expression);
        return;
      }
      m.puppet.rest(next.expression);
      if (redrawn || before.expression !== next.expression || before.still !== next.still) {
        m.painted = false;
      }
      landingOn(m);
      if (!m.visible) {
        return;
      }
      if (isStill(m)) {
        if (!m.painted) {
          drawStillSoon(m);
        }
      } else if (redrawn && !m.cold) {
        paint(m);
      }
      wake();
    },
    poke() {
      if (!isStill(m)) {
        m.puppet.poke();
        wake();
      }
    },
    dispose() {
      sight?.unobserve(canvas);
      sizes?.unobserve(canvas);
      members.delete(canvas);
      waiting.delete(m);
      if (home === m) {
        home = null;
      }
      if (flight?.target === m) {
        flight.target = null;
        unveil(flight);
        flight.since = performance.now();
      }
      if (!moving()) {
        sleep();
      }
    },
  };
}
