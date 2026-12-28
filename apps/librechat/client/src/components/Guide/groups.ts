import type { TranslationKeys } from '~/hooks';
import type { GuideDoor } from './api';

/** TENANT-ONLY. The guide's two readers, by the name their pages are listed under. */
export const GUIDE_GROUPS: Record<GuideDoor, TranslationKeys> = {
  use: 'com_guide_group_use',
  administer: 'com_guide_group_administer',
};
