import { JSX } from 'react/jsx-runtime';
import { MarkGlyph } from '~/components/MarkGlyph';
import { cn } from '~/utils/';

/** `current` follows the surrounding ink; the others pin it to a text role. */
const SPINNER_TONES = {
  current: '',
  primary: 'text-text-primary',
  secondary: 'text-text-secondary',
} as const;

interface SpinnerProps {
  className?: string;
  tone?: keyof typeof SPINNER_TONES;
  size?: string | number;
  color?: string;
}

/**
 * The product's pending indicator for call sites that predate `Button`'s `loading` (LOR-829, LOR-1085): the same
 * `MarkGlyph` as the page loader and the pending buttons, so the path, its draw keyframe and the reduced-motion rule
 * live in one place. The `spinner` class stays as the marker specs and callers look the element up by.
 */
export default function Spinner({
  className = 'm-auto',
  tone = 'current',
  size = 20,
  color,
}: SpinnerProps): JSX.Element {
  return (
    <MarkGlyph
      className={cn(className, SPINNER_TONES[tone], 'spinner')}
      size={size}
      color={color}
    />
  );
}
