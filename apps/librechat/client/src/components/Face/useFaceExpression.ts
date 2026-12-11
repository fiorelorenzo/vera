/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The expression the face wears in one conversation (LOR-1013): the activity store's value (`useActivity`) through the hold rules of
 * `faceModel`. It owns the one timer the rules need, the wait until a held expression may change or `done` may end, and nothing
 * else: a conversation that is idle sets no timer.
 */
import { useEffect, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { Constants } from 'librechat-data-provider';
import { useActivity } from '~/hooks/Activity';
import store from '~/store';
import { INITIAL_FACE, reduceFace } from './faceModel';
import type { FaceState } from './faceModel';
import type { FaceExpression } from './Face';

/**
 * `conversationId` is the conversation the face stands for (a sidebar row passes its own); unset, the open conversation. The face
 * listens (the eyes follow the writing) only for the open conversation, where the composer is.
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
