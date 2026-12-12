// WCAG 2.x relative luminance and contrast ratio, written out rather than pulled in as a
// dependency: it is nine lines of arithmetic from the spec
// (https://www.w3.org/TR/WCAG21/#dfn-relative-luminance), and every avatar hue in
// `brand.palette` is measured against it in `contrast.test.mjs` so a hue that would render
// illegibly never reaches a tenant file.

const HEX_RE = /^#([0-9a-fA-F]{6})$/;

function channel(value) {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** @param {string} hex - a "#rrggbb" colour. @returns {number} relative luminance, 0..1. */
export function relativeLuminance(hex) {
  const match = HEX_RE.exec(hex);
  if (!match) throw new Error(`relativeLuminance: "${hex}" is not a "#rrggbb" colour`);
  const int = Number.parseInt(match[1], 16);
  const r = channel((int >> 16) & 0xff);
  const g = channel((int >> 8) & 0xff);
  const b = channel(int & 0xff);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** @returns {number} the WCAG contrast ratio between two "#rrggbb" colours, 1..21. */
export function contrastRatio(hexA, hexB) {
  const lA = relativeLuminance(hexA);
  const lB = relativeLuminance(hexB);
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return (lighter + 0.05) / (darker + 0.05);
}
