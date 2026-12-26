/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What each colour of a voice paints: the disc, the accent, the clothes and their shade. A plain module, so the Settings area can
 * show a colour's swatch without loading the drawing (`rig/`), which paints with the same values.
 */
import type { FaceColor } from './ids';

export const FACE_HUES: Record<FaceColor, [string, string, string, string]> = {
  petrol: ['#d5ebe5', '#12856f', '#14806c', '#0d6455'],
  blue: ['#dbe3f8', '#3a55b4', '#3a55b4', '#2a3f8c'],
  plum: ['#ecdcf0', '#83418f', '#83418f', '#64306e'],
  coral: ['#fde0d8', '#d24a37', '#e0604c', '#bb4534'],
  mustard: ['#fbeabd', '#a87008', '#dfa426', '#b98212'],
  sage: ['#e4ecd6', '#5b7f3a', '#6b8f49', '#527036'],
  sky: ['#d3e8f5', '#1f77ab', '#2c86bb', '#1d6793'],
  graphite: ['#e3e4e8', '#4a4c5a', '#43454f', '#30323a'],
};
