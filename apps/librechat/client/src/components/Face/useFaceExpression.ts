/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The expression a face wears in one conversation: the activity store's value (`useActivity`) through the hold rules of
 * `faceModel`. It owns the one timer the rules need (a held expression may change, `done` ends, a wait grows long, a rest turns to
 * sleep).
 */
import { useEffect, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { Constants } from 'librechat-data-provider';
import { useActivity } from '~/hooks/Activity';
import store from '~/store';
import { INITIAL_FACE, reduceFace } from './faceModel';
import type { FaceState } from './faceModel';
import type { FaceExpression } from './ids';

/**
 * `conversationId` is the conversation the face stands for; unset, the open conversation. The face listens (the eyes follow the
 * writing) only for the open conversation, where the composer is.
 */
export function useFaceExpression(conversationId?: string | null): FaceExpression {
  const open = useRecoilValue(store.conversationIdByIndex(0)) ?? Constants.NEW_CONVO;
  const id = conversationId ?? open;
  const activity = useActivity(id);
  const drafting = useRecoilValue(store.composerHasDraftByIndex(0));
  const listening = id === open && drafting;
  const [face, setFace] = useState<FaceState>(INITIAL_FACE);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const step = reduceFace(face, { activity, listening, now: Date.now() });
    if (step.state !== face) {
      setFace(step.state);
    }
    if (step.wait == null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setTick((value) => value + 1), step.wait + 20);
    return () => window.clearTimeout(timer);
  }, [face, activity, listening, tick]);

  return face.expression;
}
