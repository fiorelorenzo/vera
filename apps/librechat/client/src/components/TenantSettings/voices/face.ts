/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What the Settings area knows of a voice's face, read from the tenant file with what is staged in it, so a change shows before it
 * is saved: whether faces are on, which voice is the main one, what each voice wears and how it is named in the person's words.
 */
import type { CreatureId, FaceAccessory, FaceColor, FaceStyle } from '~/components/Face/ids';
import { CREATURES } from '~/components/Face/ids';
import { parseLook, styleOf, wornBy } from '~/components/Face/look';
import type { FaceLook } from '~/components/Face/look';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';
import { currentValue } from '../ops';
import type { Staged } from '../ops';

export const FACE_STYLE_PATH = ['brand', 'faceStyle'];

/** `features.face`, on unless the tenant says otherwise. */
export const facesOn = (config: unknown, staged: Staged): boolean =>
  currentValue(config, staged, ['features', 'face']) !== false;

export const faceStyleOf = (config: unknown, staged: Staged): FaceStyle =>
  styleOf({ style: currentValue(config, staged, FACE_STYLE_PATH) });

/** The voice a new chat opens on (`rootVoiceOf` in `src/tenant/face-config.mjs`), or -1. */
export function rootIndex(config: Record<string, any>, staged: Staged): number {
  const voices: unknown[] = config.voices ?? [];
  const marked = voices.findIndex(
    (_, i) => currentValue(config, staged, ['voices', i, 'softDefault']) === true,
  );
  if (marked !== -1) {
    return marked;
  }
  return voices.length === 1 ? 0 : -1;
}

/** What the voice at `index` wears, or `undefined` when it shows its own mark (or faces are off). */
export function voiceFace(
  config: Record<string, any>,
  staged: Staged,
  index: number,
): { look: FaceLook; faceStyle: FaceStyle } | undefined {
  if (!facesOn(config, staged)) {
    return undefined;
  }
  const avatar = currentValue(config, staged, ['voices', index, 'avatar']) as
    | { kind?: string; character?: string }
    | undefined;
  const own =
    avatar?.kind === 'character' ? parseLook(avatar as Parameters<typeof parseLook>[0]) : undefined;
  const look = wornBy(own, index === rootIndex(config, staged));
  return look && { look, faceStyle: faceStyleOf(config, staged) };
}

const isCreature = (id: string): id is CreatureId => (CREATURES as readonly string[]).includes(id);

/** A character's name: a person's is a proper name in every language, a creature's is a word. */
export function characterName(id: string, localize: LocalizeFunction): string {
  if (isCreature(id)) {
    return localize(`com_face_name_${id}`);
  }
  if (id === 'bob') {
    return localize('com_tenant_settings_face_bob');
  }
  return `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
}

export const STYLE_NAMES: Record<FaceStyle, TranslationKeys> = {
  flat: 'com_tenant_settings_face_style_flat',
  ink: 'com_tenant_settings_face_style_ink',
  mini: 'com_tenant_settings_face_style_mini',
  line: 'com_tenant_settings_face_style_line',
  duo: 'com_tenant_settings_face_style_duo',
};

export const COLOR_NAMES: Record<FaceColor, TranslationKeys> = {
  petrol: 'com_tenant_settings_face_color_petrol',
  blue: 'com_tenant_settings_face_color_blue',
  plum: 'com_tenant_settings_face_color_plum',
  coral: 'com_tenant_settings_face_color_coral',
  mustard: 'com_tenant_settings_face_color_mustard',
  sage: 'com_tenant_settings_face_color_sage',
  sky: 'com_tenant_settings_face_color_sky',
  graphite: 'com_tenant_settings_face_color_graphite',
};

export const ACCESSORY_NAMES: Record<FaceAccessory, TranslationKeys> = {
  clip: 'com_tenant_settings_face_accessory_clip',
  flower: 'com_tenant_settings_face_accessory_flower',
  bow: 'com_tenant_settings_face_accessory_bow',
  band: 'com_tenant_settings_face_accessory_band',
  beret: 'com_tenant_settings_face_accessory_beret',
  cap: 'com_tenant_settings_face_accessory_cap',
  headphones: 'com_tenant_settings_face_accessory_headphones',
  crown: 'com_tenant_settings_face_accessory_crown',
  santa: 'com_tenant_settings_face_accessory_santa',
  none: 'com_tenant_settings_face_accessory_none',
};

const MARK_NAMES: Record<string, TranslationKeys> = {
  glyph: 'com_tenant_settings_avatar_kind_glyph',
  logo: 'com_tenant_settings_avatar_kind_logo',
  initial: 'com_tenant_settings_avatar_kind_initial',
};

/** A voice's `avatar` block in words, for the review of what is about to be saved. */
export function avatarWords(value: unknown, localize: LocalizeFunction): string {
  const avatar = (value ?? {}) as Record<string, unknown>;
  if (avatar.kind !== 'character') {
    const name = MARK_NAMES[String(avatar.kind)];
    return name ? localize(name) : localize('com_tenant_settings_nothing');
  }
  const words = [characterName(String(avatar.character), localize)];
  const color = COLOR_NAMES[avatar.color as FaceColor];
  const accessory = ACCESSORY_NAMES[avatar.accessory as FaceAccessory];
  if (color) {
    words.push(localize(color));
  }
  if (accessory) {
    words.push(localize(accessory));
  }
  if (typeof avatar.glasses === 'boolean') {
    words.push(
      localize(
        avatar.glasses ? 'com_tenant_settings_face_glasses' : 'com_tenant_settings_face_no_glasses',
      ),
    );
  }
  return words.join(', ');
}
