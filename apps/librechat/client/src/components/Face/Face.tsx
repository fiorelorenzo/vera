/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * One character on a square canvas, drawn and moved by the rig (`rig/`), which is loaded apart from the first page; until it is
 * here the canvas holds its place as a plain disc, so nothing shifts. It decides nothing: which voice, which expression and
 * whether it moves are the callers'.
 */
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { FaceExpression, FaceStyle } from './ids';
import type { FaceHandle, FaceOptions } from './rig';
import type { FaceLook } from './look';
import { loadRig, loadedRig } from './loadRig';
import type { Rig } from './loadRig';
import { cn } from '~/utils';

export interface FaceProps {
  look: FaceLook;
  faceStyle?: FaceStyle;
  expression?: FaceExpression;
  /** The voice the work is handed to, shown while the face asks. */
  mate?: FaceLook;
  /** Pixels, when the caller does not size it with a class. */
  size?: number;
  className?: string;
  /** Rests in the pose of its expression, with nothing moving. */
  still?: boolean;
  /** The accessible name; without one the face is decoration and hidden from assistive technology. */
  label?: string;
  /** The empty page's face, which flies to the answer on the first send. */
  home?: boolean;
  /** The face of the answer being written, where that flight lands. */
  arrive?: boolean;
}

export interface FaceRef {
  /** A short reaction, then back. */
  poke(): void;
}

export const Face = forwardRef<FaceRef, FaceProps>(function Face(
  {
    look,
    faceStyle = 'flat',
    expression = 'idle',
    mate,
    size,
    className,
    still = false,
    label,
    home = false,
    arrive = false,
  },
  ref,
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<FaceHandle | null>(null);
  const options = useRef<FaceOptions>(null!);
  options.current = {
    look,
    faceStyle,
    expression,
    mate,
    still,
    home,
    arrive,
    /* The empty page's face rises into its first gesture. */
    fresh: home,
  };

  useImperativeHandle(ref, () => ({ poke: () => handle.current?.poke() }), []);

  useLayoutEffect(() => {
    let gone = false;
    const mount = (rig: Rig) => {
      if (!gone && canvas.current) {
        handle.current = rig.mountFace(canvas.current, options.current);
      }
    };
    const rig = loadedRig();
    if (rig) {
      mount(rig);
    } else {
      /* A chunk that does not load is reported: the voices go back to their pictures. */
      loadRig().then(mount, () => undefined);
    }
    return () => {
      gone = true;
      handle.current?.dispose();
      handle.current = null;
    };
  }, []);

  const { character, color, accessory, glasses } = look;
  useLayoutEffect(() => {
    handle.current?.update(options.current);
  }, [
    character,
    color,
    accessory,
    glasses,
    mate?.character,
    mate?.color,
    mate?.accessory,
    mate?.glasses,
    faceStyle,
    expression,
    still,
    home,
    arrive,
  ]);

  return (
    <canvas
      ref={canvas}
      data-testid="face"
      data-character={character}
      data-expression={expression}
      data-still={still}
      role={label != null ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label != null ? undefined : true}
      className={cn(
        'not-data-ready:bg-surface-tertiary block not-data-ready:rounded-full',
        size == null && 'size-full',
        className,
      )}
      style={size != null ? { width: size, height: size } : undefined}
    />
  );
});

export default Face;
