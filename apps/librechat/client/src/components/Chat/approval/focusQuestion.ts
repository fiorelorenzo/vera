/**
 * TENANT-ONLY. Puts the keyboard on the yes of the question above the composer. After a sheet that covered it closed, once it has
 * gone: the sheet hands focus back to what opened it on its way out.
 */
export function focusQuestion(afterSheet = false): void {
  window.setTimeout(
    () => document.querySelector<HTMLElement>('[data-question-yes]')?.focus(),
    afterSheet ? 400 : 0,
  );
}
