import { useContext } from 'react';
import { ThemeContext } from '@librechat/client';
import { Face } from '~/components/Face';
import type { FaceStyle } from '~/components/Face';
import type { FaceLook } from '~/components/Face/look';
import { cn } from '~/utils';
import type { Staged } from './ops';
import { useSettingsImage } from './useTenantSettings';

export type AvatarSpec = { kind?: string; glyph?: string; logo?: string; hue?: string };
type Colors = { fg: string; bg: string; ring: string };
export type Palette = Record<string, Colors & { dark?: Colors }>;

const SIZES = {
  sm: 'h-10 w-10 text-base',
  md: 'h-12 w-12 text-lg',
  lg: 'h-16 w-16 text-2xl',
} as const;

/**
 * A voice's picture the way the picker draws it (`src/render/brand/avatar.mjs`): a disc in the palette's surface and ring with a
 * drawn check, a logo or the first letter of its name inside, in the palette's ink for the theme in use. It is composed here from the
 * configuration, so a change that is only staged (a new kind, a colour, an image just chosen) shows before it is saved. A logo is shown
 * through an `<img>` (a staged one from its data URL, a stored one from the service), never as markup of the tenant's in the page.
 * A voice that wears a face (`face`) is that face, still.
 */
export function VoiceAvatar({
  spec,
  palette,
  name,
  staged,
  size = 'md',
  className,
  decorative,
  face,
}: {
  spec: AvatarSpec;
  palette: Palette | undefined;
  /** The voice's name: its first letter, and the picture's accessible name. */
  name: string;
  staged?: Staged;
  size?: keyof typeof SIZES;
  className?: string;
  /** Drawn beside words that already say it (a choice, a swatch): hidden from screen readers instead of named twice. */
  decorative?: boolean;
  /** What the voice wears, where faces are on. */
  face?: { look: FaceLook; faceStyle: FaceStyle };
}) {
  const { resolvedMode } = useContext(ThemeContext);
  const entry = spec.hue ? palette?.[spec.hue] : undefined;
  const colors = entry ? ((resolvedMode === 'dark' ? entry.dark : undefined) ?? entry) : null;
  const stagedUrl = spec.logo ? staged?.images[spec.logo]?.dataUrl : undefined;
  const stored = useSettingsImage(spec.kind === 'logo' && !stagedUrl ? spec.logo : undefined);
  const src = stagedUrl ?? stored;
  const letter = Array.from(name.trim())[0]?.toUpperCase() ?? '?';

  let content: JSX.Element | null;
  if (spec.kind === 'logo') {
    content = src ? <img src={src} alt="" className="h-[69%] w-[69%] object-contain" /> : null;
  } else if (spec.kind === 'glyph' && spec.glyph === 'check') {
    content = (
      <svg viewBox="0 0 64 64" aria-hidden="true" className="h-[60%] w-[60%]">
        <path
          d="M17 20 L30.5 46 L47 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="8.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          transform="translate(32 32) scale(0.86) translate(-32 -32)"
        />
      </svg>
    );
  } else {
    content = <span aria-hidden="true">{letter}</span>;
  }

  if (face) {
    return (
      <span
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : name}
        aria-hidden={decorative ? true : undefined}
        className={cn('inline-flex shrink-0', SIZES[size], className)}
      >
        <Face still look={face.look} faceStyle={face.faceStyle} />
      </span>
    );
  }

  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative ? true : undefined}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border font-semibold',
        SIZES[size],
        colors === null && 'border-border-light bg-surface-tertiary text-text-primary',
        className,
      )}
      style={
        colors
          ? { backgroundColor: colors.bg, borderColor: colors.ring, color: colors.fg }
          : undefined
      }
    >
      {content}
    </span>
  );
}
