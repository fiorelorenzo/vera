/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Whether the person's last input was a key or a pointer. A panel that closes hands focus back to the control that opened
 * it, and the browser shows that control's focus ring and its tooltip for a focus it did not see arrive by a pointer: a
 * click on the toggle then leaves a ring and a tip standing over the header. Focus goes back for a keyboard (it is how a
 * keyboard person keeps their place) and is left alone after a pointer.
 */
let keyboard = false;

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', () => (keyboard = true), true);
  window.addEventListener('pointerdown', () => (keyboard = false), true);
}

export const lastInputWasKeyboard = (): boolean => keyboard;
