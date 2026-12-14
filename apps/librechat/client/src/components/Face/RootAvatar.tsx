/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The root voice's face where a surface draws a voice's avatar from an image address: the picker, the header, the
 * sidebar rows, the chat bubbles. When the address is the root voice's own avatar and this person sees the face, it is the face in
 * a disc (a client voice's address is never it); otherwise `fallback`, the image the surface drew before. A `live` face follows the
 * conversation's activity; a plain one rests, which is what a bubble of an answer long done and a menu row say.
 */
import { Suspense, lazy } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';
import { Face } from './Face';
import { useIsRootAgent, useIsRootAvatar, useRootFace } from './useFace';

const LiveFace = lazy(() => import('./LiveFace').then((module) => ({ default: module.LiveFace })));

export function RootAvatar({
  iconURL,
  agentId,
  fallback,
  live = false,
  conversationId,
  working = false,
  className,
}: {
  iconURL?: string | null;
  /** The voice's agent, for a surface that knows it and has no address to go by. */
  agentId?: string | null;
  fallback: ReactNode;
  live?: boolean;
  /** The conversation a live face stands for; unset, the open one. */
  conversationId?: string | null;
  /** The conversation is running: a live face wears the at-work expression. */
  working?: boolean;
  className?: string;
}) {
  /** Both hooks run on every render: a short circuit would change the hook count when the config loads. */
  const byAvatar = useIsRootAvatar(iconURL);
  const byAgent = useIsRootAgent(agentId);
  const isRoot = byAvatar || byAgent;
  const face = useRootFace();
  if (!isRoot || face == null) {
    return <>{fallback}</>;
  }
  const classes = cn('size-full', className);
  return live ? (
    <Suspense
      fallback={<Face palette={face.palette} shape="disc" expression="idle" className={classes} />}
    >
      <LiveFace
        palette={face.palette}
        conversationId={conversationId}
        working={working}
        className={classes}
      />
    </Suspense>
  ) : (
    <Face palette={face.palette} shape="disc" expression="idle" className={classes} />
  );
}

export default RootAvatar;
