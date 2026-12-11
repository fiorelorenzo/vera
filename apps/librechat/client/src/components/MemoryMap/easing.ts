/**
 * The motion tokens name their easings as CSS (`cubic-bezier(0.32, 0.72, 0, 1)`), and a canvas has no CSS transition to hand one to: this reads
 * the same string and returns the curve as a function of progress, so the map's change of level moves on the same frame as every panel does.
 */
export function bezierEasing(css: string): (t: number) => number {
  const numbers = css.match(/-?\d*\.?\d+/g)?.map(Number);
  if (css.startsWith('cubic-bezier') === false || numbers?.length !== 4) {
    return (t) => t;
  }
  const [x1, y1, x2, y2] = numbers;
  const at = (a: number, b: number, t: number) =>
    3 * a * (1 - t) ** 2 * t + 3 * b * (1 - t) * t ** 2 + t ** 3;
  const slope = (a: number, b: number, t: number) =>
    3 * a * (1 - t) ** 2 + 6 * (b - a) * (1 - t) * t + 3 * (1 - b) * t ** 2;
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let t = progress;
    for (let i = 0; i < 8; i += 1) {
      const error = at(x1, x2, t) - progress;
      const d = slope(x1, x2, t);
      if (Math.abs(error) < 1e-5 || Math.abs(d) < 1e-6) break;
      t -= error / d;
    }
    return at(y1, y2, Math.min(Math.max(t, 0), 1));
  };
}
