import { POPUP_GAP, POPUP_MARGIN, placePopup } from '../placePopup';
import type { Placement } from '../placePopup';

const MAP = { width: 1100, height: 700 };
const POPUP = { width: 400, height: 420 };

const place = (x: number, y: number, map = MAP, popup = POPUP) =>
  placePopup({ x, y }, popup, map, null) as Placement;

/** The popup's rectangle as it is drawn: its own height, unless the placement caps it. */
const boxOf = (at: Placement, popup = POPUP) => ({
  left: at.x,
  top: at.y,
  right: at.x + popup.width,
  bottom: at.y + Math.min(popup.height, at.maxHeight),
});

it('stands to the right of its point, and to the left near the right edge', () => {
  expect(place(300, 350)).toMatchObject({ side: 'right', x: 300 + POPUP_GAP });
  expect(place(1000, 350)).toMatchObject({ side: 'left', x: 1000 - POPUP_GAP - 400 });
});

it('stays inside the map near the top and the bottom, its pointer still at the point', () => {
  const top = place(300, 20);
  expect(top.y).toBe(POPUP_MARGIN);
  expect(top.pointer).toBe(20);
  const bottom = place(300, 690);
  expect(bottom.y + 420).toBe(700 - POPUP_MARGIN);
  expect(bottom.y + bottom.pointer).toBeGreaterThan(660);
});

it('goes under or over the point where neither side has the width for it, capped to the room there', () => {
  const narrow = { width: 640, height: 700 };
  const below = place(320, 200, narrow);
  expect(below).toMatchObject({ side: 'below', y: 200 + POPUP_GAP });
  const above = place(320, 560, narrow);
  expect(above.side).toBe('above');
  expect(above.y + Math.min(420, above.maxHeight)).toBe(560 - POPUP_GAP);
});

it('never covers its point and never leaves the map, wherever the point is', () => {
  for (const map of [MAP, { width: 644, height: 620 }]) {
    for (const height of [120, 420, 2000]) {
      const popup = { width: 400, height };
      for (let x = 0; x <= map.width; x += 37) {
        for (let y = 0; y <= map.height; y += 31) {
          const box = boxOf(place(x, y, map, popup), popup);
          const covers = x > box.left && x < box.right && y > box.top && y < box.bottom;
          const inside =
            box.left >= POPUP_MARGIN &&
            box.top >= POPUP_MARGIN &&
            box.right <= map.width - POPUP_MARGIN &&
            box.bottom <= map.height - POPUP_MARGIN;
          expect({ x, y, height, map, covers, inside }).toEqual({
            x,
            y,
            height,
            map,
            covers: false,
            inside: true,
          });
        }
      }
    }
  }
});

it('keeps its side while that side still fits, so that a moving map does not make it jump', () => {
  expect(placePopup({ x: 550, y: 350 }, POPUP, MAP, 'left')?.side).toBe('left');
  expect(placePopup({ x: 200, y: 350 }, POPUP, MAP, 'left')?.side).toBe('right');
});

it('is nowhere while its point is out of sight, and in the corner when it has no point at all', () => {
  for (const [x, y] of [
    [-1, 300],
    [1101, 300],
    [300, -1],
    [300, 701],
  ]) {
    expect(placePopup({ x, y }, POPUP, MAP, 'right')).toBeNull();
  }
  expect(placePopup(null, POPUP, MAP, null)).toMatchObject({
    side: null,
    x: 1100 - POPUP_MARGIN - 400,
    y: POPUP_MARGIN,
  });
});

it('stands past the ends of the links of its point, on the side they reach least', () => {
  const point = { x: 550, y: 350 };
  /** Links reaching far to the right: the popup takes the left, past the nearer ends that way. */
  const toRight = { left: 30, right: 140, top: 0, bottom: 0 };
  const left = placePopup(point, POPUP, MAP, null, toRight)!;
  expect(left.side).toBe('left');
  expect(left.x + POPUP.width).toBeLessThanOrEqual(point.x - 30);
  const right = placePopup(point, POPUP, MAP, null, { ...toRight, left: 140, right: 30 })!;
  expect(right.side).toBe('right');
  expect(right.x).toBeGreaterThanOrEqual(point.x + 30);
});

it('covers the links where standing past them would cut it', () => {
  const narrow = { width: 500, height: 500 };
  const clear = { left: 160, right: 160, top: 160, bottom: 160 };
  expect(placePopup({ x: 250, y: 250 }, POPUP, narrow, null, clear)).toEqual(
    placePopup({ x: 250, y: 250 }, POPUP, narrow, null),
  );
});
