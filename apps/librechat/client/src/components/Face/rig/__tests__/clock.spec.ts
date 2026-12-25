/**
 * @jest-environment jsdom
 */
import type { FaceOptions } from '..';
import type * as Rig from '..';

/** The page's signals, driven by hand: which faces are on screen, the motion setting, the frames. */
let sight: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
let queued: Map<number, FrameRequestCallback>;
let reducedMotion: boolean;
let motionChanged: () => void;
let hidden: boolean;
let paints: number;
let now: number;

const OPTIONS: FaceOptions = { look: { character: 'bob' }, faceStyle: 'flat', expression: 'idle' };

/** Every face a test mounted: the page's listeners outlive a test, so nothing of one may stay mounted for the next. */
const mounted: Array<{ dispose(): void }> = [];

/** A rig of its own, with its own clock. */
function load(): typeof Rig {
  let rig!: typeof Rig;
  jest.isolateModules(() => {
    rig = jest.requireActual<typeof Rig>('..');
  });
  return {
    ...rig,
    mountFace: (element, options) => {
      const handle = rig.mountFace(element, options);
      mounted.push(handle);
      return handle;
    },
  };
}

afterEach(() => {
  mounted.splice(0).forEach((handle) => handle.dispose());
});

function canvas(box = { left: 0, top: 0, width: 160 }) {
  const element = document.createElement('canvas');
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: box.width });
  element.getBoundingClientRect = () => ({ ...box, height: box.width }) as DOMRect;
  document.body.appendChild(element);
  return element;
}

const show = (element: Element, isIntersecting = true) =>
  sight([{ target: element, isIntersecting }]);

/** Runs the queued scheduled so far, `count` times over. */
function run(count = 1) {
  for (let i = 0; i < count; i++) {
    const due = [...queued.values()];
    queued.clear();
    now += 16;
    due.forEach((frame) => frame(now));
  }
}

beforeAll(() => {
  const context = Object.getPrototypeOf(document.createElement('canvas').getContext('2d'));
  context.roundRect ??= function roundRect() {};
});

beforeEach(() => {
  document.body.innerHTML = '';
  queued = new Map();
  reducedMotion = false;
  motionChanged = () => {};
  hidden = false;
  paints = 0;
  now = 0;
  let id = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => now);
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => {
    queued.set(++id, frame);
    return id;
  });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((frame) => {
    queued.delete(frame);
  });
  jest.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  window.matchMedia = jest.fn((query: string) => ({
    get matches() {
      return query.includes('reduced-motion') && reducedMotion;
    },
    addEventListener: (_: string, listener: () => void) => {
      if (query.includes('reduced-motion')) {
        motionChanged = listener;
      }
    },
  })) as unknown as typeof window.matchMedia;
  window.IntersectionObserver = jest.fn((callback) => {
    sight = callback;
    return { observe() {}, unobserve() {}, disconnect() {} };
  }) as unknown as typeof IntersectionObserver;
  window.ResizeObserver = jest.fn(() => ({
    observe() {},
    unobserve() {},
    disconnect() {},
  })) as unknown as typeof ResizeObserver;
  const clear = Object.getPrototypeOf(document.createElement('canvas').getContext('2d'));
  jest.spyOn(clear, 'clearRect').mockImplementation(() => {
    paints++;
  });
});

describe('the one clock', () => {
  it('does nothing for a face off screen, and stops when the last one leaves', () => {
    const { mountFace } = load();
    const face = canvas();
    mountFace(face, OPTIONS);
    expect(queued.size).toBe(0);
    expect(paints).toBe(0);

    show(face);
    run(3);
    expect(paints).toBe(3);
    expect(queued.size).toBe(1);

    show(face, false);
    run();
    expect(paints).toBe(3);
    expect(queued.size).toBe(0);
  });

  it('asks for one frame however many faces move, and prepares six a frame', () => {
    const { mountFace } = load();
    const faces = Array.from({ length: 9 }, () => canvas());
    faces.forEach((face) => {
      mountFace(face, OPTIONS);
      show(face);
    });
    expect(queued.size).toBe(1);
    run();
    expect(paints).toBe(6);
    expect(queued.size).toBe(1);
  });

  it('stops while the tab is hidden and starts again when it is shown', () => {
    const { mountFace } = load();
    const face = canvas();
    mountFace(face, OPTIONS);
    show(face);
    run();

    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(queued.size).toBe(0);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(queued.size).toBe(1);
  });

  it('draws a still face once per change and schedules no frame', () => {
    const { mountFace } = load();
    const face = canvas();
    const handle = mountFace(face, { ...OPTIONS, still: true });
    show(face);
    expect(paints).toBe(1);
    handle.update({ ...OPTIONS, still: true });
    expect(paints).toBe(1);
    handle.update({ ...OPTIONS, still: true, expression: 'mail' });
    expect(paints).toBe(2);
    expect(queued.size).toBe(0);
  });

  it('draws many still faces over several frames, not all at once', () => {
    const { mountFace } = load();
    const context = Object.getPrototypeOf(document.createElement('canvas').getContext('2d'));
    /* A still face costs a slow phone this long. */
    jest.spyOn(context, 'clearRect').mockImplementation(() => {
      paints++;
      now += 4;
    });
    const faces = Array.from({ length: 9 }, () => canvas());
    faces.forEach((face) => mountFace(face, { ...OPTIONS, still: true }));
    sight(faces.map((target) => ({ target, isIntersecting: true })));
    expect(paints).toBeLessThan(3);
    const drawn: number[] = [];
    while (queued.size > 0 && drawn.length < 9) {
      const before = paints;
      run();
      drawn.push(paints - before);
    }
    expect(paints).toBe(9);
    expect(Math.max(...drawn)).toBeLessThanOrEqual(2);
    expect(queued.size).toBe(0);

    /* Scrolled away and back, they are already drawn. */
    sight(faces.map((target) => ({ target, isIntersecting: false })));
    sight(faces.map((target) => ({ target, isIntersecting: true })));
    expect(paints).toBe(9);
  });

  it('under reduced motion draws one still pose per state, and follows the setting when it changes', () => {
    reducedMotion = true;
    const { mountFace } = load();
    const face = canvas();
    const handle = mountFace(face, OPTIONS);
    show(face);
    expect(paints).toBe(1);
    handle.update({ ...OPTIONS, expression: 'done' });
    handle.poke();
    expect(paints).toBe(2);
    expect(queued.size).toBe(0);

    reducedMotion = false;
    motionChanged();
    expect(queued.size).toBe(1);
    run(2);
    expect(paints).toBeGreaterThan(2);

    reducedMotion = true;
    motionChanged();
    run();
    expect(queued.size).toBe(0);
  });

  it('draws still faces again when the app changes theme', async () => {
    const { mountFace } = load();
    const face = canvas();
    mountFace(face, { ...OPTIONS, still: true });
    show(face);
    document.documentElement.classList.add('dark');
    await Promise.resolve();
    expect(paints).toBe(2);
    document.documentElement.classList.remove('dark');
  });
});

describe('the flight from the empty page to the answer', () => {
  const overlay = () => document.querySelector<HTMLCanvasElement>('[data-testid="face-flight"]');

  function send(rig: typeof Rig) {
    const home = canvas({ left: 100, top: 100, width: 160 });
    rig.mountFace(home, { ...OPTIONS, home: true });
    show(home);
    run();
    rig.depart();
    return home;
  }

  it('flies to the answer face, which is held back until it lands', () => {
    const rig = load();
    const home = send(rig);
    expect(home.style.visibility).toBe('hidden');
    expect(overlay()?.style.transform).toBe('translate(100px, 100px)');

    const answer = canvas({ left: 20, top: 40, width: 28 });
    rig.mountFace(answer, { ...OPTIONS, expression: 'thinking', arrive: true });
    show(answer);
    expect(answer.style.visibility).toBe('hidden');
    run(80);
    expect(overlay()).toBeNull();
    expect(answer.style.visibility).toBe('');
  });

  it('gives up and shows the empty page again when no answer comes', () => {
    const rig = load();
    const home = send(rig);
    run(120);
    expect(overlay()).toBeNull();
    expect(home.style.visibility).toBe('');
  });

  it('does not fly under reduced motion', () => {
    reducedMotion = true;
    const rig = load();
    const home = canvas();
    rig.mountFace(home, { ...OPTIONS, home: true });
    show(home);
    rig.depart();
    expect(overlay()).toBeNull();
    expect(home.style.visibility).toBe('');
  });
});
