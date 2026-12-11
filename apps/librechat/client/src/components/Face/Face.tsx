/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The root voice's face (LOR-1012; `docs/design/DECISIONS.md`, 2026-12-01, option A2): the mark family's tile with two eyes and the
 * open check as the mouth, painted from the tenant's palette entry (`palette`, light and dark) and never from a colour of its own.
 * Nine expressions (`FACE_EXPRESSIONS`); each is the same svg with other parts switched on, so a change of expression is a
 * transition of opacity, position and the mouth's path on the motion tokens, and a face under `prefers-reduced-motion` (or given
 * `still`) rests in the pose of its expression with nothing moving. It reads at 24 px: eyes and check weigh the same.
 *
 * It decides nothing: which expression, and whether the face is shown at all, are the callers' (`RootFace`, `useFaceEnabled`).
 */
import type { CSSProperties, ReactElement } from 'react';
import { cn } from '~/utils';
import { FACE_GEOMETRY } from './faceSpec';
import './Face.css';

export type FaceExpression =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'browsing'
  | 'waiting'
  | 'done'
  | 'sorry'
  | 'asleep';

/** One entry of the tenant's `brand.palette`: the ink, the surface and the ring, light and dark (`TFaceConfig['palette']`). */
export type FacePalette = {
  fg: string;
  bg: string;
  ring: string;
  dark: { fg: string; bg: string; ring: string };
};

type Point = [number, number];
type Stroke = { d: string; width: number };
type Pair = { left: string; right: string; width: number };
interface Geometry {
  tile: { x: number; y: number; size: number; rx: number; ring: number };
  disc: { cx: number; cy: number; r: number; ring: number };
  eyes: { open: { r: number; left: Point; right: Point }; happy: Pair; asleep: Pair };
  brows: { raised: Pair; worried: Pair };
  mouths: Record<'rest' | 'busy' | 'done' | 'sorry' | 'asleep', Stroke>;
  extras: {
    gear: {
      disc: string;
      origin: Point;
      rings: Array<{ r: number; dash?: string }>;
      width: number;
    };
    panel: {
      disc: string;
      rect: { x: number; y: number; w: number; h: number; rx: number };
      width: number;
    };
    zz: { disc: string; d: string; width: number };
    zz2: { disc: string; d: string; width: number };
  };
  expressions: Record<
    FaceExpression,
    {
      eyes: 'open' | 'happy' | 'asleep';
      brows: 'raised' | 'worried' | null;
      mouth: keyof Geometry['mouths'];
      extra: 'gear' | 'panel' | 'zz' | null;
      pose: { eyes: Point; face: Point };
    }
  >;
}
const G = FACE_GEOMETRY as unknown as Geometry;

/** Every change of expression: the motion tokens, only where motion is allowed. */
const SWAP =
  'motion-safe:transition-opacity motion-safe:duration-motion-enter motion-safe:ease-motion-enter';

/** The palette as the custom properties the stylesheet paints from. */
function paletteVars(palette: FacePalette | undefined): CSSProperties {
  if (palette == null) {
    return {};
  }
  return {
    '--face-fg': palette.fg,
    '--face-bg': palette.bg,
    '--face-ring': palette.ring,
    '--face-fg-dark': palette.dark.fg,
    '--face-bg-dark': palette.dark.bg,
    '--face-ring-dark': palette.dark.ring,
  } as CSSProperties;
}

function Part({
  on,
  name,
  className,
  children,
}: {
  on: boolean;
  name: string;
  className?: string;
  children: ReactElement | ReactElement[];
}) {
  return (
    <g data-part={name} data-on={on} className={cn('face-part', SWAP, className)}>
      {children}
    </g>
  );
}

function Strokes({ pair, className }: { pair: Pair; className?: string }) {
  return (
    <>
      <path d={pair.left} strokeWidth={pair.width} className={cn('face-stroke', className)} />
      <path d={pair.right} strokeWidth={pair.width} className={cn('face-stroke', className)} />
    </>
  );
}

export function Face({
  expression = 'idle',
  palette,
  shape = 'square',
  size,
  still = false,
  label,
  className,
}: {
  expression?: FaceExpression;
  /** The tenant's palette entry; unset, the face takes the app's neutral tokens. */
  palette?: FacePalette;
  /** `disc` for the places the head crops to a circle (a voice's avatar); `square` is the tile. */
  shape?: 'square' | 'disc';
  /** Pixels, when the caller does not size it with a class. */
  size?: number;
  /** Rests in the pose of its expression whatever the person's motion setting, for a surface that must not move. */
  still?: boolean;
  /** The accessible name; without one the face is decoration and hidden from assistive technology. */
  label?: string;
  className?: string;
}): ReactElement {
  const parts = G.expressions[expression] ?? G.expressions.idle;
  const { tile, disc, eyes, brows, mouths, extras } = G;
  const mouth = mouths[parts.mouth];
  const [eyesX, eyesY] = parts.pose.eyes;
  const style = {
    ...paletteVars(palette),
    '--face-eyes-x': `${eyesX}px`,
    '--face-eyes-y': `${eyesY}px`,
    '--face-body-y': `${parts.pose.face[1]}px`,
    ...(size != null ? { width: size, height: size } : {}),
  } as CSSProperties;
  const at = (extra: keyof Geometry['extras']) =>
    shape === 'disc' ? extras[extra].disc : undefined;
  return (
    <svg
      viewBox="0 0 64 64"
      focusable="false"
      role={label != null ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label != null ? undefined : true}
      data-testid="face"
      data-expression={expression}
      data-shape={shape}
      data-still={still}
      className={cn('face', className)}
      style={style}
    >
      {shape === 'disc' ? (
        <circle
          cx={disc.cx}
          cy={disc.cy}
          r={disc.r}
          strokeWidth={disc.ring}
          className="face-tile"
        />
      ) : (
        <rect
          x={tile.x}
          y={tile.y}
          width={tile.size}
          height={tile.size}
          rx={tile.rx}
          strokeWidth={tile.ring}
          className="face-tile"
        />
      )}
      <g className="face-body">
        <g className="face-brows">
          <Part on={parts.brows === 'raised'} name="brows-raised">
            <Strokes pair={brows.raised} />
          </Part>
          <Part on={parts.brows === 'worried'} name="brows-worried">
            <Strokes pair={brows.worried} />
          </Part>
        </g>
        <g className="face-eyes">
          <Part on={parts.eyes === 'open'} name="eyes-open">
            <g className="face-eye">
              <circle
                cx={eyes.open.left[0]}
                cy={eyes.open.left[1]}
                r={eyes.open.r}
                className="face-fill"
              />
            </g>
            <g className="face-eye">
              <circle
                cx={eyes.open.right[0]}
                cy={eyes.open.right[1]}
                r={eyes.open.r}
                className="face-fill"
              />
            </g>
          </Part>
          <Part on={parts.eyes === 'happy'} name="eyes-happy">
            <Strokes pair={eyes.happy} />
          </Part>
          <Part on={parts.eyes === 'asleep'} name="eyes-asleep">
            <Strokes pair={eyes.asleep} />
          </Part>
        </g>
        <path
          d={mouth.d}
          pathLength={1}
          strokeWidth={mouth.width}
          data-part="mouth"
          data-mouth={parts.mouth}
          style={{ d: `path("${mouth.d}")` } as CSSProperties}
          className={cn(
            'face-stroke face-mouth',
            'motion-safe:duration-motion-enter motion-safe:ease-motion-enter motion-safe:transition-[d,stroke-width]',
            !still && expression === 'thinking' && 'motion-safe:animate-mark-draw',
          )}
        />
      </g>
      <g transform={at('gear')}>
        <Part on={parts.extra === 'gear'} name="gear">
          <g className="face-gear">
            {extras.gear.rings.map(({ r, dash }) => (
              <circle
                key={r}
                cx={extras.gear.origin[0]}
                cy={extras.gear.origin[1]}
                r={r}
                strokeWidth={extras.gear.width}
                strokeDasharray={dash}
                className="face-stroke"
              />
            ))}
          </g>
        </Part>
      </g>
      <g transform={at('panel')}>
        <Part on={parts.extra === 'panel'} name="panel">
          <rect
            x={extras.panel.rect.x}
            y={extras.panel.rect.y}
            width={extras.panel.rect.w}
            height={extras.panel.rect.h}
            rx={extras.panel.rect.rx}
            strokeWidth={extras.panel.width}
            className="face-stroke face-panel"
          />
        </Part>
      </g>
      <g transform={at('zz')}>
        <Part on={parts.extra === 'zz'} name="zz-1">
          <path
            d={extras.zz.d}
            strokeWidth={extras.zz.width}
            className="face-stroke face-z face-z1"
          />
        </Part>
      </g>
      <g transform={at('zz2')}>
        <Part on={parts.extra === 'zz'} name="zz-2">
          <path
            d={extras.zz2.d}
            strokeWidth={extras.zz2.width}
            className="face-stroke face-z face-z2"
          />
        </Part>
      </g>
    </svg>
  );
}

export default Face;
