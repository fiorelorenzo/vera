/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The one way the lazy chunk of the live faces (`LiveFace`) is loaded. A chunk that does not arrive (an old tab after an update,
 * a network gone) renders `plain` in its place, never the error page.
 */
import { lazy } from 'react';
import type { ComponentType } from 'react';

type Live = typeof import('./LiveFace');

export const liveFace = <P extends object>(
  pick: (module: Live) => ComponentType<P>,
  plain: ComponentType<P>,
) =>
  lazy(() =>
    import('./LiveFace').then(
      (module) => ({ default: pick(module) }),
      () => ({ default: plain }),
    ),
  );
