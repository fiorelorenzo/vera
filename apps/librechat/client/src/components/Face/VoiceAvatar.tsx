/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md.
 *
 * A voice's face wherever a surface draws its avatar: the picker, the header, the sidebar rows, the messages, the new chat. When
 * the voice has a look and this person sees faces it is the face; otherwise `fallback`, what the surface drew before. Only two of
 * them move: the empty page's (`motion="home"`) and the newest answer's (`motion="answer"`). Every other is still, and a running
 * chat's row wears the pose of waiting or of work.
 */
import { Suspense, lazy } from 'react';
import type { ReactNode } from 'react';
import { useVoiceLook } from './useFace';
import type { VoiceRef } from './useFace';
import { cn } from '~/utils';
import { Face } from './Face';

const bare = (face: ReactNode) => face;

const HomeFace = lazy(() => import('./LiveFace').then((module) => ({ default: module.HomeFace })));
const AnswerFace = lazy(() =>
  import('./LiveFace').then((module) => ({ default: module.AnswerFace })),
);
const ListedFace = lazy(() =>
  import('./LiveFace').then((module) => ({ default: module.ListedFace })),
);

export function VoiceAvatar({
  voiceId,
  agentId,
  iconURL,
  fallback,
  motion,
  running = false,
  conversationId,
  className,
  frame = bare,
}: VoiceRef & {
  fallback: ReactNode;
  /** The box the face is drawn in, where the surface sizes its picture with one; the fallback brings its own. */
  frame?: (face: ReactNode) => ReactNode;
  motion?: 'home' | 'answer';
  /** The conversation is running, and is the one `conversationId` names. */
  running?: boolean;
  conversationId?: string | null;
  className?: string;
}) {
  const voice = useVoiceLook({ voiceId, agentId, iconURL });
  if (voice == null) {
    return <>{fallback}</>;
  }
  const classes = cn('size-full', className);
  const resting = <Face still look={voice.look} faceStyle={voice.faceStyle} className={classes} />;
  let live: ReactNode;
  if (motion === 'home') {
    live = <HomeFace voice={voice} className={classes} />;
  } else if (motion === 'answer') {
    live = <AnswerFace voice={voice} className={classes} />;
  } else if (running && conversationId) {
    live = <ListedFace voice={voice} conversationId={conversationId} className={classes} />;
  } else {
    return <>{frame(resting)}</>;
  }
  return <>{frame(<Suspense fallback={resting}>{live}</Suspense>)}</>;
}

export default VoiceAvatar;
