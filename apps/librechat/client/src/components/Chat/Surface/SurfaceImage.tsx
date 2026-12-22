/**
 * TENANT-ONLY. A picture of a surface. The browser loads no remote address a surface names: until the head proxies pictures, the text
 * alternative stands where the picture would.
 */
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export default function SurfaceImage({
  alt,
  className,
}: {
  url: string;
  alt: string;
  className?: string;
}): ReactNode {
  const localize = useLocalize();
  const name = alt || localize('com_ui_surface_picture');
  return (
    <span
      role="img"
      aria-label={name}
      className={cn(
        'bg-surface-tertiary text-text-secondary flex items-center justify-center overflow-hidden rounded-md p-1 text-center text-xs',
        className,
      )}
    >
      <span aria-hidden="true" className="line-clamp-2 [overflow-wrap:anywhere]">
        {name}
      </span>
    </span>
  );
}
