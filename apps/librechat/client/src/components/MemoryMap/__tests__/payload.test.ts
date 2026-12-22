import {
  buildGrid,
  cellAt,
  fitAll,
  nearest,
  place,
  projectAt,
  toMap,
  toScreen,
  zoomAt,
} from '../camera';
import { decodeLayout } from '../payload';
import { statesOf } from '../MemoryMapView';
import { POINT } from '../renderer';
import { POINTS, download } from '../testLayout';

const size = { width: 1000, height: 600 };

describe('the layout download', () => {
  it('gives back each point as the service wrote it, positions summed back from their differences', () => {
    const layout = decodeLayout(download());
    expect(layout.count).toBe(4);
    expect([...layout.xy]).toEqual(POINTS.flatMap((p) => [p.x, p.y]));
    expect([...layout.day]).toEqual(POINTS.map((p) => p.day));
    expect([...layout.cell]).toEqual(POINTS.map((p) => p.cell));
    expect([...layout.type]).toEqual(POINTS.map((p) => p.type));
    expect(layout.projects.map((p) => p.name)).toEqual(['homebase', 'acme']);
  });

  it('refuses bytes that are not one', () => {
    expect(() => decodeLayout(new TextEncoder().encode('{"code":"x"}').buffer)).toThrow();
  });
});

describe('where a tap lands', () => {
  const layout = decodeLayout(download());
  const grid = buildGrid(layout);
  const all = () => true;

  it('shows the whole map, and keeps the place under the pointer when zooming', () => {
    const camera = fitAll(layout, size);
    for (const project of layout.projects) {
      const [x, y] = toScreen(camera, size, project.x, project.y);
      expect(x).toBeGreaterThan(0);
      expect(x).toBeLessThan(size.width);
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(size.height);
    }
    const before = toMap(camera, size, 100, 100);
    const closer = zoomAt(camera, size, 100, 100, 4, [camera.k, camera.k * 100]);
    expect(closer.k).toBeCloseTo(camera.k * 4);
    expect(toMap(closer, size, 100, 100)[0]).toBeCloseTo(before[0]);
    expect(toMap(closer, size, 100, 100)[1]).toBeCloseTo(before[1]);
  });

  it('finds the nearest shown point within reach, its theme and project, or nothing', () => {
    expect(nearest(layout, grid, 19100, 20100, 500, all)).toBe(0);
    expect(nearest(layout, grid, 19500, 20000, 5000, (p) => p !== 0)).toBe(1);
    expect(nearest(layout, grid, 60000, 1000, 500, all)).toBe(-1);
    expect(cellAt(layout, 20500, 20500)).toBe(0);
    expect(projectAt(layout, 50000, 41000)).toBe(1);
    expect(projectAt(layout, 1000, 1000)).toBe(-1);
  });

  it('places a label only where no other is', () => {
    const placed: { left: number; top: number; width: number; height: number }[] = [];
    expect(place(placed, { left: 0, top: 0, width: 50, height: 16 })).toBe(true);
    expect(place(placed, { left: 30, top: 8, width: 50, height: 16 })).toBe(false);
    expect(place(placed, { left: 60, top: 0, width: 50, height: 16 })).toBe(true);
  });
});

describe('the filters', () => {
  const layout = decodeLayout(download());

  it('dim what the kind or the period leaves out and hide what was removed, from the download alone', () => {
    expect([...statesOf(layout, null, undefined, new Set())]).toEqual([0, 0, 0, 0]);
    expect([...statesOf(layout, 'world', undefined, new Set())]).toEqual([
      POINT.shown,
      POINT.dimmed,
      POINT.dimmed,
      POINT.shown,
    ]);
    const from = new Date(20150 * 86_400_000).toISOString().slice(0, 10);
    expect([...statesOf(layout, null, from, new Set([3]))]).toEqual([
      POINT.dimmed,
      POINT.dimmed,
      POINT.shown,
      POINT.gone,
    ]);
  });
});
