/** Where the memory popup sits inside the map, beside its point: a pure function of the point, the popup's natural size and the map's. */
import type { Size } from './camera';

/** From the point to the popup's edge: clear of the ring around an open point, with room for the pointer. */
export const POPUP_GAP = 18;
/** The popup never comes closer than this to the map's edges. */
export const POPUP_MARGIN = 12;
/** The pointer stays this far from the popup's corners. */
const CORNER = 20;
/** How far under the popup's top the point sits when it is beside it: at the height of its first lines. */
const LEAD = 56;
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
 * point. `previous` is kept while it still fits, so that a map being moved does not make the popup jump from side to side. `null` when the
 * point is out of sight: the popup waits, hidden, for it to come back. With no point at all (a memory the map does not hold yet) it takes
 * the top right corner.
 */
export function placePopup(
  point: { x: number; y: number } | null,
  popup: Size,
  map: Size,
  previous: PopupSide | null,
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

  const fitsRight = point.x + POPUP_GAP + width <= map.width - POPUP_MARGIN;
  const fitsLeft = point.x - POPUP_GAP - width >= POPUP_MARGIN;
  if (fitsRight || fitsLeft) {
    let side: PopupSide = fitsRight ? 'right' : 'left';
    if (previous === 'left' && fitsLeft) side = 'left';
    const height = Math.min(popup.height, tall);
    const y = clamp(point.y - LEAD, POPUP_MARGIN, map.height - POPUP_MARGIN - height);
    return {
      x: side === 'right' ? point.x + POPUP_GAP : point.x - POPUP_GAP - width,
      y,
      maxHeight: tall,
      side,
      pointer: clamp(point.y - y, CORNER, height - CORNER),
    };
  }

  const room = {
    below: map.height - POPUP_MARGIN - (point.y + POPUP_GAP),
    above: point.y - POPUP_GAP - POPUP_MARGIN,
  };
  const need = Math.min(popup.height, ENOUGH);
  let side: 'below' | 'above' = room.below >= room.above ? 'below' : 'above';
  if ((previous === 'below' || previous === 'above') && room[previous] >= need) side = previous;
  else if (room.below >= popup.height) side = 'below';
  else if (room.above >= popup.height) side = 'above';
  const maxHeight = Math.max(0, room[side]);
  const height = Math.min(popup.height, maxHeight);
  const x = clamp(point.x - width / 2, POPUP_MARGIN, map.width - POPUP_MARGIN - width);
  return {
    x,
    y: side === 'below' ? point.y + POPUP_GAP : point.y - POPUP_GAP - height,
    maxHeight,
    side,
    pointer: clamp(point.x - x, CORNER, width - CORNER),
  };
}
