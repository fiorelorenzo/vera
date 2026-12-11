/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The root voice's face where its mark would be (LOR-1015). With the tenant's switch and the person's both on it is the `Face`,
 * painted from the tenant's palette; with either off it is `fallback`, the mark the surface drew before the face existed, so
 * turning the face off gives back exactly what was there.
 */
import type { ReactNode } from 'react';
import { Face } from './Face';
import { useRootFace } from './useFace';
import type { FaceExpression } from './Face';

export function RootFace({
  fallback,
  expression,
  size,
  shape,
  still,
  label,
  className,
}: {
  /** What the surface draws when this person does not see the face. */
  fallback: ReactNode;
  expression?: FaceExpression;
  size?: number;
  shape?: 'square' | 'disc';
  still?: boolean;
  label?: string;
  className?: string;
}) {
  const face = useRootFace();
  if (face === undefined) {
    return <>{fallback}</>;
  }
  return (
    <Face
      palette={face.palette}
      expression={expression}
      size={size}
      shape={shape}
      still={still}
      label={label}
      className={className}
    />
  );
}

export default RootFace;
