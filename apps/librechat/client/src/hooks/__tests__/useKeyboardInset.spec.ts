/**
 * @jest-environment @happy-dom/jest-environment
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import useKeyboardInset, {
  COMPOSER_GAP_PX,
  isTextEntry,
  keyboardIsUp,
  KEYBOARD_MIN_PX,
  overshoot,
} from '../useKeyboardInset';

/** A `visualViewport` the test can shrink: what a phone's keyboard does to it. */
function installViewport(height: number) {
  const listeners = new Map<string, Set<() => void>>();
  const viewport = {
    height,
    width: 390,
    offsetTop: 0,
    addEventListener: (type: string, fn: () => void) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
    set: (next: number, offsetTop = 0) => {
      viewport.height = next;
      viewport.offsetTop = offsetTop;
      listeners.get('resize')?.forEach((fn) => fn());
    },
  };
  Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
  return viewport;
}

const read = (name: string) => document.documentElement.style.getPropertyValue(name);
const field = () => document.getElementById('t') as HTMLTextAreaElement;

/** Gives the hook's frame callback time to run when the right outcome is that nothing happened. */
const settle = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 50);
  return promise;
};

describe('keyboardIsUp', () => {
  it('is a keyboard only when the visible part is clearly shorter than the page', () => {
    expect(keyboardIsUp(844, 508)).toBe(true);
    expect(keyboardIsUp(844, 844 - KEYBOARD_MIN_PX)).toBe(false);
    expect(keyboardIsUp(844, 844 - KEYBOARD_MIN_PX - 1)).toBe(true);
    /** The browser's own toolbar coming back is not one. */
    expect(keyboardIsUp(844, 790)).toBe(false);
  });
});

describe('overshoot', () => {
  it('is how far a box and the gap under it reach past the visible bottom, never negative', () => {
    expect(overshoot(500, COMPOSER_GAP_PX, 508)).toBe(4);
    expect(overshoot(500, COMPOSER_GAP_PX, 600)).toBe(0);
    expect(overshoot(507.2, 0, 500)).toBe(8);
  });
});

describe('isTextEntry', () => {
  it('is true for what raises a keyboard and false for what does not', () => {
    const make = (html: string) => {
      document.body.innerHTML = html;
      return document.body.firstElementChild;
    };
    expect(isTextEntry(make('<textarea></textarea>'))).toBe(true);
    expect(isTextEntry(make('<input type="text" />'))).toBe(true);
    expect(isTextEntry(make('<input type="search" />'))).toBe(true);
    expect(isTextEntry(make('<input type="checkbox" />'))).toBe(false);
    expect(isTextEntry(make('<input type="text" readonly />'))).toBe(false);
    expect(isTextEntry(make('<button></button>'))).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
});

describe('useKeyboardInset (LOR-677)', () => {
  const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  beforeEach(() => {
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    document.body.innerHTML = '<textarea id="t"></textarea><button id="b"></button>';
  });
  afterEach(() => {
    if (original) {
      Object.defineProperty(window, 'visualViewport', original);
    } else {
      Reflect.deleteProperty(window, 'visualViewport');
    }
    document.documentElement.removeAttribute('style');
  });

  it('publishes the visible height while a field is focused and the keyboard is up, and clears it after', async () => {
    const viewport = installViewport(844);
    const { unmount } = renderHook(() => useKeyboardInset());

    act(() => field().focus());
    act(() => viewport.set(508, 0));

    await waitFor(() => expect(read('--app-height')).toBe('508px'));
    expect(read('--app-top')).toBe('0px');
    /** The gesture bar's inset is under the keyboard: not counted a second time. */
    expect(read('--keyboard-safe-bottom')).toBe('0px');

    act(() => {
      field().blur();
      viewport.set(844, 0);
    });
    await waitFor(() => expect(read('--app-height')).toBe(''));
    expect(read('--keyboard-safe-bottom')).toBe('');
    unmount();
  });

  it('scrolls the composer above the keyboard when its bottom is under it', async () => {
    const viewport = installViewport(844);
    document.body.innerHTML =
      '<div id="area" style="overflow-y:auto"><form id="f"><textarea id="t"></textarea></form></div>';
    const area = document.getElementById('area') as HTMLElement;
    Object.defineProperty(area, 'scrollHeight', { value: 900, configurable: true });
    Object.defineProperty(area, 'clientHeight', { value: 500, configurable: true });
    // The form's bottom sits at 520 while the visible part is 508 tall: 520 + the page's gap is 24 under it.
    (document.getElementById('f') as HTMLElement).getBoundingClientRect = () =>
      ({ bottom: 520 }) as DOMRect;
    renderHook(() => useKeyboardInset());
    act(() => field().focus());
    act(() => viewport.set(508, 0));
    await waitFor(() => expect(area.scrollTop).toBe(520 + COMPOSER_GAP_PX - 508));
  });

  it('follows a pan of the visible part inside the page', async () => {
    const viewport = installViewport(844);
    renderHook(() => useKeyboardInset());
    act(() => field().focus());
    act(() => viewport.set(508, 120));
    await waitFor(() => expect(read('--app-top')).toBe('120px'));
  });

  it('does nothing without a field in focus, even when the visible part is short', async () => {
    const viewport = installViewport(844);
    renderHook(() => useKeyboardInset());
    act(() => (document.getElementById('b') as HTMLButtonElement).focus());
    act(() => viewport.set(508, 0));
    await settle();
    expect(read('--app-height')).toBe('');
  });

  it('does nothing for the browser toolbar returning', async () => {
    const viewport = installViewport(844);
    renderHook(() => useKeyboardInset());
    act(() => field().focus());
    act(() => viewport.set(790, 0));
    await settle();
    expect(read('--app-height')).toBe('');
  });

  it('is a no-op in a browser with no visual viewport, and removes what it set on unmount', async () => {
    Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true });
    expect(() => renderHook(() => useKeyboardInset()).unmount()).not.toThrow();

    const viewport = installViewport(844);
    const { unmount } = renderHook(() => useKeyboardInset());
    act(() => field().focus());
    act(() => viewport.set(508, 0));
    await waitFor(() => expect(read('--app-height')).toBe('508px'));
    unmount();
    expect(read('--app-height')).toBe('');
  });
});
