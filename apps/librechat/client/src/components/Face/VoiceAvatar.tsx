/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md.
 *
 * A voice's face wherever a surface draws its avatar: the picker, the header, the sidebar rows, the messages, the new chat. When
 * the voice has a look and this person sees faces it is the face; otherwise `fallback`, what the surface drew before. Only two of
 * them move: the empty page's (`motion="home"`) and the newest answer's (`motion="answer"`). Every other is still, and a running
 * chat's row wears the pose of waiting or of work.
 */
import { Suspense, lazy } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { useVoiceLook } from './useFace';
import type { VoiceRef } from './useFace';
import type { VoiceProps } from './LiveFace';
import { useRigBroken } from './loadRig';
import { cn } from '~/utils';
import { Face } from './Face';

const bare = (face: ReactNode) => face;

/* A chunk that does not arrive (an old tab after an update, a network gone) leaves the still face, never the error page. */
const still = ({ voice, className }: VoiceProps) => (
  <Face still look={voice.look} faceStyle={voice.faceStyle} className={className} />
);
type Live = typeof import('./LiveFace');
const live = <P extends VoiceProps>(pick: (module: Live) => ComponentType<P>) =>
  lazy(() =>
    import('./LiveFace').then(
      (module) => ({ default: pick(module) }),
      () => ({ default: still as ComponentType<P> }),
    ),
  );

const HomeFace = live((module) => module.HomeFace);
const AnswerFace = live((module) => module.AnswerFace);
const ListedFace = live((module) => module.ListedFace);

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
  branch = '',
}: VoiceRef & {
  /** Which branch of the thread an answer's face stands on. */
  branch?: string;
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
  const broken = useRigBroken();
  if (voice == null || broken) {
    return <>{fallback}</>;
  }
  const classes = cn('size-full', className);
  const resting = <Face still look={voice.look} faceStyle={voice.faceStyle} className={classes} />;
  let live: ReactNode;
  if (motion === 'home') {
    live = <HomeFace voice={voice} className={classes} />;
  } else if (motion === 'answer') {
    live = <AnswerFace voice={voice} branch={branch} className={classes} />;
  } else if (running && conversationId) {
    live = <ListedFace voice={voice} conversationId={conversationId} className={classes} />;
  } else {
    return <>{frame(resting)}</>;
  }
  return <>{frame(<Suspense fallback={resting}>{live}</Suspense>)}</>;
}

export default VoiceAvatar;
