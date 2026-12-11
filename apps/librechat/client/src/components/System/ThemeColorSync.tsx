import { useEffect } from 'react';

/** A computed colour the page really paints: opaque `rgb()`/`rgba()`, not the transparent default. */
const opaque = (value: string): string | null => {
  const match = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
    value.trim(),
  );
  if (match == null) {
    return null;
  }
  const alpha = match[4] == null ? 1 : parseFloat(match[4]) / (match[4].endsWith('%') ? 100 : 1);
  return alpha === 1 ? `rgb(${match[1]}, ${match[2]}, ${match[3]})` : null;
};

/**
 * The colour the page paints behind everything, as a CSS colour: the body's own background (the dark page is `--presentation`,
 * not the darker `--surface-primary` token), else the `--presentation` token the body is meant to paint.
 */
export function readSurfaceColor(root: HTMLElement = document.documentElement): string | null {
  const painted = opaque(getComputedStyle(document.body).backgroundColor);
  if (painted != null) {
    return painted;
  }
  const channels = getComputedStyle(root).getPropertyValue('--presentation').trim();
  const parts = channels.split(/\s+/).filter(Boolean);
  return parts.length === 3 ? `rgb(${parts.join(', ')})` : null;
}

/** Points `<meta name="theme-color">` at the page surface so the Android status
 *  bar (and its icon contrast) follows the light and dark themes instead of the
 *  one colour index.html ships. */
export function applyThemeColor(): void {
  const color = readSurfaceColor();
  if (color == null) {
    return;
  }
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta == null) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = color;
}

export default function ThemeColorSync() {
  useEffect(() => {
    applyThemeColor();
    const observer = new MutationObserver(applyThemeColor);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return null;
}
