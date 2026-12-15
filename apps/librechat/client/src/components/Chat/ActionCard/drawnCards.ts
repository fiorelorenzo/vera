import { useLayoutEffect } from 'react';
import { atom, useSetAtom } from 'jotai';
import { atomFamily } from 'jotai/utils';

/**
 * TENANT-ONLY. The composed cards that are on screen right now, per conversation, by card id (one entry per mounted card).
 *
 * A composed card is answered where the call happened, and the composer then only points to it. That holds for a call the thread draws
 * under its own part. It does not hold for a call a subagent made: the thread shows the subagent's one line and the call sits inside the
 * subagent's panel, which is closed unless the person opened it (live, the nested call is not on the message at all until it is saved), so
 * a pointer to a card nobody could see left the run waiting with nothing to answer. The composer's review panel therefore stands down only
 * while a mounted card holds the question, the same rule as a browser card's band (`browserBandIdsFamily`): a card that is not drawn, for
 * any reason, leaves the default review to answer the call.
 */
export const drawnCardIdsFamily = atomFamily((_conversationId: string) =>
  atom<readonly string[]>([]),
);

/** Declares the card `cardId` drawn for as long as the caller is mounted. Made in a layout effect, so the review panel is never painted for a card that is about to claim the question. */
export function useDrawnCardClaim(conversationId: string, cardId: string): void {
  const setDrawn = useSetAtom(drawnCardIdsFamily(conversationId));
  useLayoutEffect(() => {
    setDrawn((current) => [...current, cardId]);
    return () =>
      setDrawn((current) => {
        const at = current.indexOf(cardId);
        return at < 0 ? current : [...current.slice(0, at), ...current.slice(at + 1)];
      });
  }, [setDrawn, cardId]);
}
