/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md.
 *
 * How one voice looks, checked against the ids the head knows: the tenant file is read by another program, and a character this
 * head does not draw must fall back to what the surface drew before, never break it.
 */
import type { TFaceConfig, TFaceLook } from 'librechat-data-provider';
import type { CharacterId, FaceAccessory, FaceColor, FaceStyle } from './ids';
import { CHARACTER_IDS, FACE_ACCESSORIES, FACE_COLORS, FACE_STYLES, WOMEN } from './ids';

export interface FaceLook {
  character: CharacterId;
  color?: FaceColor;
  accessory?: FaceAccessory;
  glasses?: boolean;
}

/** What the root voice wears when its voice names no character the head draws. */
export const ROOT_LOOK: FaceLook = { character: 'bob' };

const known = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.includes(value as T) ? (value as T) : undefined;

/** The look the head can draw from what the tenant wrote, or `undefined` for a character it does not have. */
export function parseLook(written: TFaceLook | undefined): FaceLook | undefined {
  const character = known(CHARACTER_IDS, written?.character);
  if (written == null || character == null) {
    return undefined;
  }
  return {
    character,
    color: known(FACE_COLORS, written.color),
    accessory: known(FACE_ACCESSORIES, written.accessory),
    glasses: written.glasses,
  };
}

/**
 * The look of one voice, or `undefined` when it has none (it keeps its image). The root voice always has one: its own, else the
 * default, since it takes only a woman's face.
 */
export function lookOf(face: TFaceConfig, voiceId: string, isRoot: boolean): FaceLook | undefined {
  const look = parseLook(face.looks?.[voiceId]);
  if (!isRoot) {
    return look;
  }
  return look != null && known(WOMEN, look.character) != null ? look : ROOT_LOOK;
}

export const styleOf = (face: TFaceConfig): FaceStyle => known(FACE_STYLES, face.style) ?? 'flat';
