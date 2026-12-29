/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * Somebody who is only in a team (head role `PERSON`): their app holds what is theirs and asks the head for nothing else, so
 * whatever is the installation's is left out, not asked for and refused.
 */
import { atom, useAtomValue, useStore } from 'jotai';
import { SystemRoles } from 'librechat-data-provider';

/** The one agent of somebody only in a team: no list holds it and no document stands behind it (`services/ownAgents.js`). */
export const OUTSIDER_AGENT_ID = 'agent_outsider';

export const isPersonUser = (user: { role?: string } | null | undefined): boolean =>
  user?.role === SystemRoles.PERSON;

/**
 * Written by the sign-in (`hooks/AuthContext.tsx`) together with the user, so a query mounted by that same render already knows.
 * An atom that needs no provider: a query hook that reads it is used wherever its query client is.
 */
export const personAtom = atom(false);

/** Whether the signed-in person is only in a team. */
export default function useIsPerson(): boolean {
  /* The subscription redraws on a change; the store is read for a render the sign-in's other writes caused, which would
     otherwise hold the value of the one before and let a query mounted before the user ask. */
  useAtomValue(personAtom);
  return useStore().get(personAtom);
}

/** The pages of their app; any other address is the installation's and answers with their own chat (`routes/Root.tsx`). */
export const PERSON_PAGES =
  /^\/(?:c|files|memory|settings|teams|skills\/rules|connections)(?:\/|$)/;
