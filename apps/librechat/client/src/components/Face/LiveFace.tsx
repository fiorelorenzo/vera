/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The faces that follow the activity store: the empty page's, the answer's, a running chat's row and the working row's words.
 * They are their own module, loaded on demand by `VoiceAvatar` and the working row: the activity store reaches the run-panel
 * hooks and the auth context, and a surface as basic as an avatar must not pull those into its import chain (it made
 * `AuthContext` evaluate before it had exported).
 */
import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { Constants } from 'librechat-data-provider';
import { isSubmittingFamily } from '@librechat/chat/react';
import { useWorkingRowSlot } from '~/components/Chat/Messages/ui/WorkingRowSlot';
import useIsWaitingChat from '~/data-provider/SSE/useIsWaitingChat';
import { LOADING_LATE_MS } from '~/components/Loading';
import { useActivity } from '~/hooks/Activity';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';
import { useFaceExpression } from './useFaceExpression';
import { useFaceLine, useVoiceLook } from './useFace';
import type { VoiceFace } from './useFace';
import { CREATURES } from './ids';
import type { CreatureId, FaceExpression } from './ids';
import { atWork } from './faceModel';
import type { FaceRef } from './Face';
import { Face } from './Face';

/** How long the empty page greets before it settles. */
export const HELLO_MS = 2600;

/** What the empty page's face does at rest, by the device's clock. */
export function restingAt(hour: number): FaceExpression {
  if (hour >= 23 || hour < 5) {
    return 'night';
  }
  return hour < 11 ? 'morning' : 'idle';
}

export interface VoiceProps {
  voice: VoiceFace;
  className?: string;
}

/**
 * The big face of the empty page: it greets once, keeps the hours, reads while the person writes and reacts to a tap. On the
 * first send it flies to the answer.
 */
export function HomeFace({ voice, className }: VoiceProps) {
  const localize = useLocalize();
  const raw = useFaceExpression();
  const [greeting, setGreeting] = useState<FaceExpression>('hello');
  const face = useRef<FaceRef>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setGreeting(restingAt(new Date().getHours())), HELLO_MS);
    return () => window.clearTimeout(timer);
  }, []);

  /* A creature is named for what is drawn; a person's face goes by its voice's name. */
  const { character } = voice.look;
  const name = (CREATURES as readonly string[]).includes(character)
    ? localize(`com_face_name_${character as CreatureId}`)
    : voice.label;

  const drawn = (
    <Face
      ref={face}
      home
      look={voice.look}
      faceStyle={voice.faceStyle}
      expression={raw === 'idle' ? greeting : raw}
    />
  );
  /* Nothing moves under reduced motion, so there is nothing to tap for. */
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return <div className={className}>{drawn}</div>;
  }
  return (
    <button
      type="button"
      data-testid="home-face"
      aria-label={localize('com_face_tap', { 0: name })}
      onClick={() => face.current?.poke()}
      className={cn(
        'focus-visible:ring-ring-primary block cursor-pointer rounded-full focus-visible:ring-2 focus-visible:outline-hidden',
        className,
      )}
    >
      {drawn}
    </button>
  );
}

/**
 * The face of the newest answer of the open chat, the one that moves: it follows the run, and rests until there was one in front of
 * it (an old chat just opened is still). On a working answer (a `WorkingRow` has registered its slot in the message's row) it wears
 * the same at-work expression the row's words say: the activity store is written a render late, so the raw value could still read
 * done or idle while the row says what the assistant is doing.
 */
export function AnswerFace({ voice, branch = '', className }: VoiceProps & { branch?: string }) {
  const open = useRecoilValue(store.conversationIdByIndex(0)) ?? Constants.NEW_CONVO;
  /* The thread's rows have no key, so this one is reused when another chat or branch is opened: what it was doing is not carried
     over. The first message giving a new chat its id is the same scene, and so is a send: the server gives the message it answers
     an id of its own, which changes the branch mid-run. */
  const submitting = useAtomValue(isSubmittingFamily(0));
  const [scene, setScene] = useState({ open, branch, n: 0 });
  if (scene.open !== open || scene.branch !== branch) {
    const fromNew = scene.open === Constants.NEW_CONVO;
    const same = submitting ? scene.open === open || fromNew : fromNew && scene.branch === branch;
    setScene({ open, branch, n: same ? scene.n : scene.n + 1 });
  }
  return <AnswerScene key={scene.n} open={open} voice={voice} className={className} />;
}

function AnswerScene({ open, voice, className }: VoiceProps & { open: string }) {
  const { activity } = useActivity(open);
  const raw = useFaceExpression();
  const submitting = useAtomValue(isSubmittingFamily(0));
  const { slot } = useWorkingRowSlot();
  const expression = slot != null || submitting ? atWork(raw) : raw;
  const [woken, setWoken] = useState(false);
  if (!woken && (submitting || expression !== 'idle')) {
    setWoken(true);
  }

  /* The voice the work was handed to stays shown for as long as the face asks it, which outlasts a quick call. */
  const agent = activity.kind === 'tool' ? activity.agent : undefined;
  const [handed, setHanded] = useState(agent);
  if (agent != null && agent !== handed) {
    setHanded(agent);
  }
  const mate = useVoiceLook({ agentId: expression === 'asking' ? handed : undefined });

  return (
    <Face
      arrive={submitting}
      look={voice.look}
      faceStyle={voice.faceStyle}
      expression={expression}
      mate={mate?.look}
      still={!woken}
      className={className}
    />
  );
}

/** A running chat's row: still, in the pose of waiting for the person or of work. */
export function ListedFace({
  voice,
  conversationId,
  className,
}: VoiceProps & { conversationId: string }) {
  const waiting = useIsWaitingChat(conversationId);
  return (
    <Face
      still
      look={voice.look}
      faceStyle={voice.faceStyle}
      expression={waiting ? 'waiting' : 'working'}
      className={className}
    />
  );
}

/**
 * The working answer that has nothing to show yet, for the root voice: one line on the answer's text column. The answer's own
 * face wears the expression, so the row draws none; it says in words what the assistant is doing once the wait has lasted
 * `LOADING_LATE_MS` (the rule of every large wait), and the answer's elapsed time stands beside the words (`ElapsedTimer` draws it
 * into `slot`, so the time appears once). The words are the only live region: the time never announces its tick.
 */
export function WorkingRow() {
  const expression = atWork(useFaceExpression());
  const line = useFaceLine(expression);
  const { setSlot } = useWorkingRowSlot();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), LOADING_LATE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      data-testid="working-row"
      data-late={late ? 'true' : 'false'}
      className={cn(
        'text-text-secondary motion-safe:duration-motion-fast flex min-h-5 items-baseline gap-1.5 text-sm motion-safe:transition-opacity motion-safe:ease-in-out',
        late ? 'opacity-100' : 'opacity-0',
      )}
    >
      <p role="status" aria-busy="true" data-testid="working-row-line" className="m-0">
        {line}
      </p>
      <span
        ref={setSlot}
        data-testid="working-row-time"
        className="inline-flex items-baseline gap-1.5 before:content-['·'] empty:hidden"
      />
    </div>
  );
}
