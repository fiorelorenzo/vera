/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The phone's on-screen keyboard must never cover the composer (LOR-677). Browsers disagree about what
 * the keyboard does to the page: some shrink the layout viewport (`interactive-widget=resizes-content`,
 * `index.html`), some only the visual viewport and leave the layout viewport, and so `100dvh`, as tall
 * as before, so everything past the keyboard's top edge is drawn under it. Measured 2026-10-20 on an
 * Android 16 emulator in a Chrome tab: the composer's attach and send buttons sat under Gboard.
 *
 * What is true in every case is `window.visualViewport`: the part of the page the person can see. While a
 * text field is focused and that part is clearly shorter than the page was before (a keyboard is at least
 * a couple of hundred pixels; the browser's own toolbar is under a hundred), this publishes on `<html>`:
 *
 *   --app-height               the visible height, which the app's root takes instead of `100dvh`
 *   --app-top                  how far the visible part is panned down inside the layout viewport
 *   --keyboard-safe-bottom     0px: the gesture bar `env(safe-area-inset-bottom)` reports is under the
 *                              keyboard, and counting it again would float the composer above a gap
 *
 * and removes all three the moment the keyboard goes, so a desktop, or a phone with no keyboard up, runs
 * on `100dvh` and the real safe-area inset as before. Mount once, at the app root.
 *
 * Fitting the page above the keyboard is not the whole of it. The landing composer sits in a scrolling area, and the
 * browser scrolls a focused field into view by its caret line only, so its buttons showed and its bottom padding stayed
 * under the keyboard (measured in a Chrome tab, 2026-10-20). While a keyboard is up the composer's form is scrolled until
 * its bottom, and the gap the page keeps below it (`COMPOSER_GAP_PX`), is above the keyboard's top edge.
 */
import { useEffect } from 'react';

/** A software keyboard is taller than this; the browser's own toolbar, collapsing or returning, is not. */
export const KEYBOARD_MIN_PX = 120;

const NON_TEXT_INPUTS: Record<string, true> = {
  button: true,
  checkbox: true,
  color: true,
  file: true,
  image: true,
  radio: true,
  range: true,
  reset: true,
  submit: true,
};

/** A focused element a keyboard comes up for. */
export function isTextEntry(element: Element | null): boolean {
  if (element instanceof HTMLTextAreaElement) {
    return !element.readOnly;
  }
  if (element instanceof HTMLInputElement) {
    return !element.readOnly && NON_TEXT_INPUTS[element.type] !== true;
  }
  return element instanceof HTMLElement && element.isContentEditable;
}

/** Whether `visibleHeight` is short enough, against the page height without a keyboard, to be one. */
export function keyboardIsUp(pageHeight: number, visibleHeight: number): boolean {
  return pageHeight - visibleHeight > KEYBOARD_MIN_PX;
}

/** What shows below the composer's form while the keyboard is up: its padding is inside the form, this is the page's own gap. */
export const COMPOSER_GAP_PX = 12;

/** How far the bottom of the box (`bottom`, `gap` below it) is past the bottom of what the person can see; 0 when it is not. */
export function overshoot(bottom: number, gap: number, visibleBottom: number): number {
  return Math.max(0, Math.ceil(bottom + gap - visibleBottom));
}

/** The nearest ancestor that scrolls, or the page. */
function scrollerOf(element: Element): Element {
  for (let node = element.parentElement; node != null; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

/** Scrolls the focused field's composer above the keyboard, when its bottom is under it. */
function revealComposer(viewport: VisualViewport) {
  const field = document.activeElement;
  if (field == null) {
    return;
  }
  const box = field.closest('form') ?? field;
  const past = overshoot(
    box.getBoundingClientRect().bottom,
    COMPOSER_GAP_PX,
    viewport.offsetTop + viewport.height,
  );
  if (past > 0) {
    scrollerOf(box).scrollTop += past;
  }
}

const PROPERTIES = ['--app-height', '--app-top', '--keyboard-safe-bottom'] as const;

export default function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) {
      return undefined;
    }
    const root = document.documentElement;
    /** The page's height with no keyboard: follows the layout viewport while nothing is being typed
     * into (the browser toolbar moves it), and is held while something is. */
    let page = window.innerHeight;
    let frame = 0;

    const apply = () => {
      frame = 0;
      const typing = isTextEntry(document.activeElement);
      if (!typing || window.innerHeight > page) {
        page = window.innerHeight;
      }
      if (typing && keyboardIsUp(page, viewport.height)) {
        root.style.setProperty('--app-height', `${Math.round(viewport.height)}px`);
        root.style.setProperty('--app-top', `${Math.round(viewport.offsetTop)}px`);
        root.style.setProperty('--keyboard-safe-bottom', '0px');
        revealComposer(viewport);
      } else {
        PROPERTIES.forEach((name) => root.style.removeProperty(name));
      }
    };
    const schedule = () => {
      if (frame === 0) {
        frame = window.requestAnimationFrame(apply);
      }
    };
    /** A turn of the phone is a new page height, not a keyboard. */
    const reset = () => {
      page = window.innerHeight;
      schedule();
    };

    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', reset);
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    schedule();

    return () => {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', reset);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('focusout', schedule);
      window.cancelAnimationFrame(frame);
      PROPERTIES.forEach((name) => root.style.removeProperty(name));
    };
  }, []);
}
