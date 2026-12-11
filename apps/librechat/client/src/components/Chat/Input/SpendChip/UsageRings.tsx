/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The plan account's windows drawn as concentric rings (LOR-755): the longest window outside, the shortest inside, each filled
 * clockwise from twelve o'clock to its used share in its own state's colour, on a track. One window is one ring, a little
 * heavier. Decoration only: the chip's accessible name and the popover say every window in words, so the colour is never the
 * only signal and the drawing is hidden from assistive technology.
 */
import type { RingWindow } from './spendModel';
import { STATES } from '~/components/TenantSettings/usage/UsageWindows';
import { cn } from '~/utils';

/** The drawing is a 20-unit box shown at 18px. A pair is an outer ring and an inner one; a single ring is larger and heavier. */
const BOX = 20;
const SHOWN = 18;
const GEOMETRY = {
  pair: [
    { radius: 8.5, stroke: 2 },
    { radius: 5, stroke: 2 },
  ],
  single: [{ radius: 7.5, stroke: 2.5 }],
} as const;
/** Arcs are drawn along a path of length 100, so a dash length is a percentage of the circle. */
const PATH = 100;

function Ring({
  window,
  radius,
  stroke,
}: {
  window: RingWindow | null;
  radius: number;
  stroke: number;
}) {
  const centre = BOX / 2;
  // A value above zero is never drawn shorter than the stroke, so 2% is visible.
  const minimum = (stroke / (2 * Math.PI * radius)) * PATH;
  const length =
    window == null || window.fraction <= 0 ? 0 : Math.max(window.fraction * PATH, minimum);
  return (
    <>
      <circle
        cx={centre}
        cy={centre}
        r={radius}
        fill="none"
        strokeWidth={stroke}
        className="stroke-border-medium"
      />
      {window != null && length > 0 && (
        <circle
          data-testid="usage-ring"
          data-window={window.id}
          data-state={window.state}
          cx={centre}
          cy={centre}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          pathLength={PATH}
          transform={`rotate(-90 ${centre} ${centre})`}
          style={{ strokeDasharray: `${length} ${PATH}` }}
          className={cn(
            'motion-safe:duration-theme-fast stroke-current motion-safe:transition-[stroke-dasharray] motion-safe:ease-out',
            STATES[window.state].text,
          )}
        />
      )}
    </>
  );
}

/** Rings for the windows given outermost first (see `ringWindows`); with none, one empty track. */
export default function UsageRings({ windows }: { windows: readonly RingWindow[] }) {
  const geometry = windows.length >= 2 ? GEOMETRY.pair : GEOMETRY.single;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-testid="usage-rings"
      viewBox={`0 0 ${BOX} ${BOX}`}
      width={SHOWN}
      height={SHOWN}
      className="shrink-0"
    >
      {geometry.map((ring, index) => (
        <Ring key={index} window={windows[index] ?? null} {...ring} />
      ))}
    </svg>
  );
}
