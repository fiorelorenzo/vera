import { useMemo } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';

type SkeletonAttributes = { route: string; side: string; width: string | null };

declare global {
  interface Window {
    /** Defined by `index.html`: which shape of the app the skeleton takes here. */
    __lcSkeleton?: () => SkeletonAttributes;
  }
}

/**
 * The screen of an app that cannot draw itself yet: a skeleton shaped like it, with no text and no
 * icons, the same markup `index.html` paints before the bundle runs (`#app-skeleton`). With `failed`
 * it says so and offers to load again, so it is never the last thing a person sees.
 */
export default function BootScreen({ failed = false }: { failed?: boolean }) {
  const localize = useLocalize();
  const skeleton = useMemo(
    () => ({
      html: document.getElementById('app-skeleton')?.innerHTML ?? '',
      attributes: window.__lcSkeleton?.(),
    }),
    [],
  );

  if (failed) {
    return (
      <div
        role="alert"
        data-testid="boot-error"
        className="bg-surface-canvas text-text-primary fixed inset-0 z-[1000] flex flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="max-w-sm text-sm">{localize('com_ui_boot_failed')}</p>
        {/* A reload, not a refetch: a request that never answers is not an error to read again, and an installed app
            has no reload button of its own. */}
        <Button onClick={() => window.location.reload()}>{localize('com_ui_retry')}</Button>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-label={localize('com_ui_loading')}
      data-testid="boot-screen"
      data-skeleton=""
      data-route={skeleton.attributes?.route ?? 'new'}
      data-side={skeleton.attributes?.side ?? 'open'}
      className="fixed inset-0 z-[1000]"
      style={
        skeleton.attributes?.width != null
          ? ({ '--boot-side': skeleton.attributes.width } as React.CSSProperties)
          : undefined
      }
      dangerouslySetInnerHTML={{ __html: skeleton.html }}
    />
  );
}
