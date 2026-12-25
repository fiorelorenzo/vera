import React, { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MapCanvas from '../MapCanvas';
import type { MapHandle } from '../MapCanvas';
import { fitAll, toScreen } from '../camera';
import { decodeLayout, decodeLinks } from '../payload';
import type { LayerName } from '../renderer';
import { download, linksDownload } from '../testLayout';

/** What the canvas hands the card, by layer: the segments `x1, y1, x2, y2, strength` last drawn. */
const mockDrawn: Partial<Record<LayerName, number[]>> = {};
jest.mock('../renderer', () => ({
  ...jest.requireActual('../renderer'),
  createRenderer: () => ({
    load: jest.fn(),
    states: jest.fn(),
    links: (name: LayerName, segments: number[]) => {
      mockDrawn[name] = segments;
    },
    draw: jest.fn(),
    dispose: jest.fn(),
  }),
}));

const layout = { ...decodeLayout(download()), links: [[0, 0, 1]] as [number, number, number][] };
/** Point 0 is closest to 1, 1 to 0, 2 to 0. */
const closest = decodeLinks(linksDownload([[1], [0], [0], []]));
const size = { width: 1000, height: 600 };
const onSelect = jest.fn();

beforeEach(() => {
  jest
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ ...size, left: 0, top: 0, x: 0, y: 0 } as DOMRect);
});

const view = (selected: number) => (
  <MapCanvas
    ref={createRef<MapHandle>()}
    layout={layout}
    states={new Uint8Array(layout.count)}
    focusTheme={-1}
    selected={selected}
    neighbours={[]}
    closest={closest}
    snippets={[]}
    label="Map"
    keysHint="Keys"
    reducedMotion
    projectName={() => ''}
    themeName={() => ''}
    onSelect={onSelect}
    onBackground={jest.fn()}
    onFrame={jest.fn()}
    onFocusTheme={jest.fn()}
    onSettle={jest.fn()}
    onUnsupported={jest.fn()}
  />
);

const pairs = (name: LayerName) => (mockDrawn[name]?.length ?? 0) / 5;

it('draws links with nothing open, and all of an open memory’s own over them', () => {
  const { rerender } = render(view(-1));
  /** Four memories are in view: the links between them are there without opening anything. */
  expect(pairs('near')).toBe(2);
  expect(pairs('open')).toBe(0);

  rerender(view(0));
  /** 0 to 1, and 2, which counts 0 as its closest. */
  expect(pairs('open')).toBe(2);
  expect(mockDrawn.halo).toEqual(mockDrawn.open);
});

it('opens the memory that is tapped once close to it', async () => {
  jest.useFakeTimers();
  render(view(-1));
  const canvas = screen.getByTestId('memory-map-canvas');
  const camera = fitAll(layout, size);
  const [x, y] = toScreen(camera, size, layout.xy[0], layout.xy[1]);
  for (let i = 0; i < 5; i += 1) {
    fireEvent.wheel(canvas, { deltaY: -200, clientX: x, clientY: y });
  }
  /** jsdom has no `PointerEvent`: a mouse event of the pointer's name carries the place of the tap. */
  for (const type of ['pointerdown', 'pointerup']) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    fireEvent(canvas, event);
  }
  await act(async () => {
    jest.runOnlyPendingTimers();
  });
  expect(onSelect).toHaveBeenCalledWith(0, false);
  jest.useRealTimers();
});
