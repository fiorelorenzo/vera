/** TENANT-ONLY. What the send button added to a waiting surface says: whether it sends a choice or what was written. */
import { inputOf } from 'librechat-data-provider';
import type { SurfaceState } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

const CHOICES: Readonly<Record<string, true>> = { ChoicePicker: true, 'vera.Gallery': true };

export function sendCaptionKey(surface: SurfaceState): TranslationKeys {
  const inputs = [...surface.components.values()].filter((component) => inputOf(component) != null);
  return inputs.length > 0 && inputs.every((component) => CHOICES[component.component] === true)
    ? 'com_ui_surface_send_choice'
    : 'com_ui_surface_send_answer';
}
