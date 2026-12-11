import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MapCanvas from '../MapCanvas';
import type { MapCanvasProps } from '../MapCanvas';
import type { Scene } from '../scene';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const node = (id: string, x: number, y: number, r = 100) => ({
  key: `theme:${id}`,
  id,
  kind: 'theme' as const,
  x,
  y,
  r,
  label: id,
  detail: '',
  colour: 0,
  weight: r,
});

const scene = (nodes = [node('a', 0, 0)]): Scene => ({
  level: 'themes',
  nodes,
  edges: [],
  bounds: { minX: -100, minY: -100, maxX: 100, maxY: 100 },
});

/** jsdom has no PointerEvent: a mouse event that carries the pointer's id is what the canvas reads. */
class TestPointerEvent extends MouseEvent {
  pointerId: number;

  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}
Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });

let queued: FrameRequestCallback[] = [];
let clock = 10_000;

/** Runs the queued asked for so far, `step` ms apart, until none is asked for; the number of queued drawn. */
function settle(step = 60): number {
  let drawn = 0;
  while (queued.length > 0 && drawn < 40) {
    const callbacks = queued;
    queued = [];
    clock += step;
    callbacks.forEach((callback) => callback(clock));
    drawn += 1;
  }
  return drawn;
}

beforeEach(() => {
  queued = [];
  clock = 10_000;
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    queued.push(callback);
    return queued.length;
  });
  jest.spyOn(performance, 'now').mockImplementation(() => clock);
  HTMLElement.prototype.setPointerCapture = jest.fn();
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 500,
  });
});

const props = (over: Partial<MapCanvasProps> = {}): MapCanvasProps => ({
  scene: scene(),
  sceneKey: 'themes',
  label: 'map',
  direction: null,
  selectedKey: null,
  reveal: null,
  reducedMotion: false,
  onOpen: jest.fn(),
  onUp: null,
  ...over,
});

type Recorded = {
  __getEvents: () => { type: string; props: { radius?: number } }[];
  __clearEvents: () => void;
};
const recorder = () =>
  (screen.getByTestId('memory-map-canvas') as HTMLCanvasElement).getContext(
    '2d',
  ) as unknown as Recorded;

/** Runs `act`, lets the queued it asked for draw, and gives the radius of the first circle of the last one: an island's size on the screen. */
function islandAfter(act?: () => void): number {
  const ctx = recorder();
  ctx.__clearEvents();
  act?.();
  settle();
  const arcs = ctx.__getEvents().filter((event) => event.type === 'arc');
  return arcs[0].props.radius ?? 0;
}

describe('the change of level', () => {
  it('is drawn as a zoom over a few queued', () => {
    const { rerender } = render(<MapCanvas {...props()} />);
    settle();
    rerender(
      <MapCanvas
        {...props({ sceneKey: 'entities', scene: scene([node('b', 0, 0)]), direction: 'in' })}
      />,
    );

    expect(settle()).toBeGreaterThan(2);
  });

  it('is one frame, with no animation, under reduced motion', () => {
    const { rerender } = render(<MapCanvas {...props({ reducedMotion: true })} />);
    settle();
    rerender(
      <MapCanvas
        {...props({
          sceneKey: 'entities',
          scene: scene([node('b', 0, 0)]),
          direction: 'in',
          reducedMotion: true,
        })}
      />,
    );

    expect(settle()).toBe(1);
  });
});

describe('zoom', () => {
  it('grows an island with the wheel, around the pointer, and the buttons do the same from the middle', () => {
    render(<MapCanvas {...props()} />);
    settle();
    clock += 5000;
    const fit = () => fireEvent.click(screen.getByTestId('memory-map-fit'));
    const before = islandAfter(fit);

    const afterWheel = islandAfter(() =>
      fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
        deltaY: -200,
        clientX: 400,
        clientY: 250,
      }),
    );
    expect(afterWheel).toBeGreaterThan(before);

    const afterButton = islandAfter(() =>
      fireEvent.click(screen.getByTestId('memory-map-zoom-in')),
    );
    expect(afterButton).toBeGreaterThan(afterWheel);

    expect(islandAfter(() => fireEvent.click(screen.getByTestId('memory-map-fit')))).toBeCloseTo(
      before,
      3,
    );
  });

  it('goes into the island under the pointer when the zoom passes the level, and out when it passes the other way', () => {
    const onOpen = jest.fn();
    const onUp = jest.fn();
    render(<MapCanvas {...props({ onOpen, onUp })} />);
    settle();
    clock += 5000;

    fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
      deltaY: -600,
      clientX: 400,
      clientY: 250,
    });
    fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
      deltaY: -600,
      clientX: 400,
      clientY: 250,
    });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    expect(onUp).not.toHaveBeenCalled();

    onOpen.mockClear();
    fireEvent.click(screen.getByTestId('memory-map-fit'));
    clock += 5000;
    fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
      deltaY: 600,
      clientX: 400,
      clientY: 250,
    });
    fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
      deltaY: 600,
      clientX: 400,
      clientY: 250,
    });
    expect(onUp).toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('lets a trackpad’s tail run out after a change of level without carrying on through the next', () => {
    const onOpen = jest.fn();
    render(<MapCanvas {...props({ onOpen })} />);
    settle();

    fireEvent.wheel(screen.getByTestId('memory-map-canvas'), {
      deltaY: -900,
      clientX: 400,
      clientY: 250,
    });
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('the keyboard', () => {
  const nodes = [node('left', -200, 0, 60), node('right', 200, 0, 90), node('below', 0, 200, 40)];
  const open = () => {
    const onOpen = jest.fn();
    const onUp = jest.fn();
    render(<MapCanvas {...props({ scene: scene(nodes), onOpen, onUp })} />);
    settle();
    const host = screen.getByTestId('memory-map-host');
    act(() => host.focus());
    return { host, onOpen, onUp };
  };

  it('lands on the heaviest node, says it, and walks to the next one the arrow points at', () => {
    const { host } = open();

    expect(screen.getByTestId('memory-map-spoken')).toHaveTextContent('right');
    fireEvent.keyDown(host, { key: 'ArrowLeft' });
    expect(screen.getByTestId('memory-map-spoken')).toHaveTextContent('left');
    fireEvent.keyDown(host, { key: 'ArrowDown' });
    expect(screen.getByTestId('memory-map-spoken')).toHaveTextContent('below');
  });

  it('opens the node it is on with Enter and goes up with Backspace', () => {
    const { host, onOpen, onUp } = open();
    fireEvent.keyDown(host, { key: 'ArrowLeft' });
    fireEvent.keyDown(host, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'left' }));

    fireEvent.keyDown(host, { key: 'Backspace' });
    expect(onUp).toHaveBeenCalledTimes(1);
  });

  it('zooms with plus and minus and fits with zero', () => {
    const { host } = open();
    const before = islandAfter(() => fireEvent.keyDown(host, { key: '0' }));

    expect(islandAfter(() => fireEvent.keyDown(host, { key: '+' }))).toBeGreaterThan(before);
    expect(
      islandAfter(() => {
        fireEvent.keyDown(host, { key: '-' });
        fireEvent.keyDown(host, { key: '-' });
      }),
    ).toBeLessThan(before);
    expect(islandAfter(() => fireEvent.keyDown(host, { key: '0' }))).toBeCloseTo(before, 3);
  });

  it('has no Backspace to go up from the top level', () => {
    const onUp = jest.fn();
    render(<MapCanvas {...props({ onUp: null })} />);
    const host = screen.getByTestId('memory-map-host');
    act(() => host.focus());
    fireEvent.keyDown(host, { key: 'Backspace' });
    expect(onUp).not.toHaveBeenCalled();
  });
});

describe('the pointer', () => {
  it('opens the node a click lands on and not one a drag ends on', () => {
    const onOpen = jest.fn();
    render(<MapCanvas {...props({ onOpen })} />);
    settle();
    const canvas = screen.getByTestId('memory-map-canvas');

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 400, clientY: 250 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 400, clientY: 250 });
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 400, clientY: 250 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 460, clientY: 280 });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 460, clientY: 280 });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('shows what a node is on hover and nothing where there is none', () => {
    render(<MapCanvas {...props()} />);
    settle();
    const canvas = screen.getByTestId('memory-map-canvas');

    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 400, clientY: 250 });
    expect(screen.getByTestId('memory-map-tip')).toHaveTextContent('a');
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 5, clientY: 5 });
    expect(screen.queryByTestId('memory-map-tip')).toBeNull();
  });
});
