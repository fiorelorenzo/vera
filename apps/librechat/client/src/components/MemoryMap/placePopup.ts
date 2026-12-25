/** Where the memory popup sits inside the map, beside its point: a pure function of the point, the popup's natural size and the map's. */
import type { Size } from './camera';
import type { Clear } from './links';

/** From the point to the popup's edge: clear of the ring around an open point, with room for the pointer. */
export const POPUP_GAP = 18;
/** The popup never comes closer than this to the map's edges. */
export const POPUP_MARGIN = 12;
/** The pointer stays this far from the popup's corners. */
const CORNER = 20;
/** How far under the popup's top the point sits when it is beside it: at the height of its first lines. */
const LEAD = 56;
/** Past the end of the farthest link: its ring and a breath. */
const PAST_LINKS = 10;
/** A popup that keeps its side above or below its point as the map moves needs at least this much of it. */
const ENOUGH = 240;

export type PopupSide = 'right' | 'left' | 'below' | 'above';

export type Placement = {
  x: number;
  y: number;
  maxHeight: number;
  /** Where the popup is from its point, or `null` when it has no point to stand by. */
  side: PopupSide | null;
  /** Where the pointer is along the popup's edge facing the point, from its top or left. */
  pointer: number;
};

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/**
 * Beside the point (right, else left) when the map has the width for it, else under or over it, always inside the map and never over the
 * point. With `clear`, how far the point's links reach, it stands past their ends where the map has the room, on the side they reach least;
 * where it does not, it covers them rather than be cut. `previous` is kept while it still fits, so that a map being moved does not make the
 * popup jump from side to side. `null` when the point is out of sight: the popup waits, hidden, for it to come back. With no point at all (a
 * memory the map does not hold yet) it takes the top right corner.
 */
export function placePopup(
  point: { x: number; y: number } | null,
  popup: Size,
  map: Size,
  previous: PopupSide | null,
  clear: Clear | null = null,
): Placement | null {
  const width = popup.width;
  const tall = map.height - 2 * POPUP_MARGIN;
  if (point == null) {
    return {
      x: Math.max(POPUP_MARGIN, map.width - POPUP_MARGIN - width),
      y: POPUP_MARGIN,
      maxHeight: tall,
      side: null,
      pointer: 0,
    };
  }
  if (point.x < 0 || point.y < 0 || point.x > map.width || point.y > map.height) return null;

  /** From the point to the popup on a side: past the ring and past the ends of the links that reach that way. */
  const gap = {
    right: Math.max(POPUP_GAP, (clear?.right ?? 0) + PAST_LINKS),
    left: Math.max(POPUP_GAP, (clear?.left ?? 0) + PAST_LINKS),
    below: Math.max(POPUP_GAP, (clear?.bottom ?? 0) + PAST_LINKS),
    above: Math.max(POPUP_GAP, (clear?.top ?? 0) + PAST_LINKS),
  };
  const fitsRight = point.x + gap.right + width <= map.width - POPUP_MARGIN;
  const fitsLeft = point.x - gap.left - width >= POPUP_MARGIN;
  if (fitsRight || fitsLeft) {
    let side: 'right' | 'left' =
      fitsRight && (!fitsLeft || gap.right <= gap.left) ? 'right' : 'left';
    if (previous === 'right' && fitsRight) side = 'right';
    if (previous === 'left' && fitsLeft) side = 'left';
    const height = Math.min(popup.height, tall);
    const y = clamp(point.y - LEAD, POPUP_MARGIN, map.height - POPUP_MARGIN - height);
    return {
      x: side === 'right' ? point.x + gap.right : point.x - gap.left - width,
      y,
      maxHeight: tall,
      side,
      pointer: clamp(point.y - y, CORNER, height - CORNER),
    };
  }

  const room = {
    below: map.height - POPUP_MARGIN - (point.y + gap.below),
    above: point.y - gap.above - POPUP_MARGIN,
  };
  const need = Math.min(popup.height, ENOUGH);
  if (clear != null && room.below < need && room.above < need)
    return placePopup(point, popup, map, previous);
  let side: 'below' | 'above' = room.below >= room.above ? 'below' : 'above';
  if ((previous === 'below' || previous === 'above') && room[previous] >= need) side = previous;
  else if (room.below >= popup.height) side = 'below';
  else if (room.above >= popup.height) side = 'above';
  const maxHeight = Math.max(0, room[side]);
  const height = Math.min(popup.height, maxHeight);
  const x = clamp(point.x - width / 2, POPUP_MARGIN, map.width - POPUP_MARGIN - width);
  return {
    x,
    y: side === 'below' ? point.y + gap.below : point.y - gap.above - height,
    maxHeight,
    side,
    pointer: clamp(point.x - x, CORNER, width - CORNER),
  };
}
