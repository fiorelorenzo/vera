import { buildGrid } from '../camera';
import { DENSITIES, farLinks, linkedTo, nearLinks } from '../links';
import { decodeLayout, decodeLinks } from '../payload';
import type { Layout } from '../payload';
import { POINT } from '../renderer';
import { download, linksDownload } from '../testLayout';

/** The four points of the invented layout, with a second link between its two themes. */
const layout: Layout = {
  ...decodeLayout(download()),
  themes: [
    { id: 'th-aaaaaaaaaa', name: 'Garden' },
    { id: 'th-bbbbbbbbbb', name: 'Kitchen' },
    { id: 'th-cccccccccc', name: 'Attic' },
  ],
  cells: [
    [0, 0, 20000, 20000, 6000, 3],
    [1, 1, 50000, 40000, 4000, 1],
    [0, 2, 25000, 25000, 100, 1],
  ],
  cell: Uint16Array.from([0, 0, 2, 1]),
  links: [
    [0, 2, 3],
    [0, 1, 9],
  ],
};
const grid = buildGrid(layout);
const all = () => new Uint8Array(layout.count);
/** Point 0 is closest to 1, 1 to 0, 2 to 1, 3 to 2. */
const nearest = decodeLinks(linksDownload([[1], [0], [1], [2]]));
const everywhere: [number, number, number, number] = [0, 0, 65535, 65535];
/** Zoomed far enough out that every link of the invented layout is short on screen. */
const k = 0.001;
const calm = { ...DENSITIES.calm, perMemory: 1, inView: 4 };

const segments = (values: number[]) =>
  Array.from({ length: values.length / 5 }, (_, i) => values.slice(i * 5, i * 5 + 5));

it('reads back each point’s closest ones from the links download', () => {
  expect(nearest.per).toBe(1);
  expect([...nearest.closest]).toEqual([1, 0, 1, 2]);
  expect([...decodeLinks(linksDownload([[3, 1], [], [0], [200000]])).closest]).toEqual([
    3, 1, -1, -1, 0, -1, 200000, -1,
  ]);
});

describe('from far', () => {
  it('draws the strongest links between themes, the strongest last and at full strength, and between projects', () => {
    const one = farLinks(layout, all(), { ...calm, themeLinks: 1 });
    expect(segments(one.themes)).toEqual([[20000, 20000, 50000, 40000, 1]]);
    expect(segments(one.projects)).toEqual([[20000, 20000, 50000, 40000, 1]]);
    const two = segments(farLinks(layout, all(), calm).themes);
    expect(two.map(([, , x]) => x)).toEqual([25000, 50000]);
    expect(two[0][4]).toBeLessThan(two[1][4]);
  });

  it('dims a link whose theme a filter leaves with nothing', () => {
    const states = all();
    states[3] = POINT.dimmed;
    const [weak, strong] = segments(farLinks(layout, states, calm).themes);
    expect(weak[4]).toBeGreaterThan(0.3);
    expect(strong[4]).toBeLessThan(0.2);
  });
});

describe('between the memories in view', () => {
  it('joins each to its closest once, and nothing while the view holds too many', () => {
    const drawn = segments(
      nearLinks(layout, nearest, grid, all(), everywhere, everywhere, k, calm),
    );
    /** 0 and 1 are each other's closest: one link; 2 to 1 and 3 to 2. */
    expect(drawn).toHaveLength(3);
    expect(
      nearLinks(layout, nearest, grid, all(), everywhere, everywhere, k, { ...calm, inView: 3 }),
    ).toEqual([]);
  });

  it('fades a link as it gets long on screen, and never to nothing', () => {
    const strengths = (zoom: number) =>
      segments(nearLinks(layout, nearest, grid, all(), everywhere, everywhere, zoom, calm)).map(
        ([, , , , strength]) => strength,
      );
    expect(strengths(k)).toEqual([1, 1, 1]);
    /** 0 to 1 is 2236 units, 56 pixels at 0.025; 3 to 2 crosses the map. */
    const [short, , long] = strengths(0.025);
    expect(short).toBeCloseTo(1, 1);
    expect(long).toBeCloseTo(0.12);
  });

  it('draws no link to a memory far outside the view', () => {
    /** The three points around the first theme's heart, not the fourth, whose closest is one of them. */
    const left: [number, number, number, number] = [15000, 15000, 30000, 30000];
    expect(
      segments(nearLinks(layout, nearest, grid, all(), left, left, k, calm)).map(([, , x]) => x),
    ).toEqual([21000, 21000]);
  });

  it('dims a link with a point a filter leaves out and drops one with a removed point', () => {
    const states = all();
    states[3] = POINT.dimmed;
    states[0] = POINT.gone;
    const drawn = segments(
      nearLinks(layout, nearest, grid, states, everywhere, everywhere, k, calm),
    );
    expect(drawn.map(([, , , , strength]) => strength).sort()).toEqual([0.15, 1]);
  });
});

it('gives an open memory its closest ones and those that count it among theirs', () => {
  expect(linkedTo(layout.count, nearest, 1, []).sort()).toEqual([0, 2]);
  expect(linkedTo(layout.count, null, 1, [0, 9]).sort()).toEqual([0]);
});
