import { useState } from 'react';
import { useToastContext } from '@librechat/client';
import { apiBaseUrl, PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import type { ArtifactSharePerson, ArtifactShareState } from './types';
import { useArtifactShare, usePublicLink, useShareArtifact } from './usePublishedArtifacts';
import {
  NO_PEOPLE_CHANGES,
  addPeople,
  applyPeopleChanges,
  removePerson,
  changesSince,
} from '~/components/Sharing/audienceDraft';
import { UNKNOWN_AUDIENCE, audienceOf, isExpired } from '~/components/Sharing/audience';
import type { PeopleChanges } from '~/components/Sharing/audienceDraft';
import type { Audience } from '~/components/Sharing/audience';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

/** The one access choice: who may open the artifact besides the people listed. */
export type ArtifactAccess = 'people' | 'everyone' | 'link';

/** The most people one artifact is shared with by name, as the artifacts service caps it. */
export const MAX_PEOPLE = 50;

/** What was changed and not saved; an absent choice is what the server holds. */
type Draft = { people: PeopleChanges<ArtifactSharePerson>; access?: ArtifactAccess };

const UNTOUCHED: Draft = { people: NO_PEOPLE_CHANGES };

const idOf = (person: ArtifactSharePerson) => person.id;

export const personPrincipal = (person: ArtifactSharePerson): TPrincipal => ({
  type: PrincipalType.USER,
  id: person.id,
  name: person.name,
  email: person.email,
});

/** The changes applied to one reading of the share. */
function chosenFrom(state: ArtifactShareState | undefined, draft: Draft) {
  const heldPeople = state?.people ?? [];
  let heldAccess: ArtifactAccess = 'people';
  if (state?.publicPath != null) {
    heldAccess = 'link';
  } else if (state?.everyone === true) {
    heldAccess = 'everyone';
  }
  const people = applyPeopleChanges(heldPeople, draft.people, idOf);
  const users = people.map(idOf);
  return {
    heldPeople,
    heldAccess,
    access: draft.access ?? heldAccess,
    people,
    users,
    peopleChanged:
      users.length !== heldPeople.length || heldPeople.some((person) => !users.includes(person.id)),
  };
}

/**
 * Who one artifact is shared with, as its owner is choosing it. Nothing is written until `save`, which reads the share again,
 * closes the public link first, then replaces the share, then opens the link: a failure part way never leaves it more open
 * than what was chosen. The server decides who may share at all.
 */
export default function useArtifactAudience(slug: string) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const held = useArtifactShare(slug, true);
  const share = useShareArtifact(slug);
  const publish = usePublicLink(slug);
  const [draft, setDraft] = useState<Draft>(UNTOUCHED);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const state = held.data;
  const publicPath = state?.publicPath ?? null;
  const { heldPeople, heldAccess, access, people, peopleChanged } = chosenFrom(state, draft);
  const changed = access !== heldAccess || peopleChanged;

  let audience: Audience = audienceOf({
    people: heldPeople.map(personPrincipal),
    everyone: state?.everyone === true,
    link: publicPath != null && !isExpired(state?.publicExpiresAt),
  });
  if (state == null) {
    audience = held.isError
      ? { kind: 'failed', retry: () => void held.refetch() }
      : UNKNOWN_AUDIENCE;
  }
  /* What is on screen stays when it cannot be read again; only saving against it waits. */
  const readFailed = state != null && held.isError;

  const attempt = async (write: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(false);
    try {
      await write();
    } catch (error) {
      console.error('Failed to share the artifact:', error);
      setFailed(true);
      showToast({
        message: localize('com_artifacts_share_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    attempt(async () => {
      const sent = draft;
      /* The share is replaced whole, so what is sent is the changes over what the server holds at this moment. */
      const latest = (await held.refetch({ throwOnError: true })).data;
      if (latest == null) {
        throw new Error('the share could not be read');
      }
      const next = chosenFrom(latest, sent);
      /* "Anyone with the link" says nothing about everyone inside, which stays as it was. */
      const everyone = next.access === 'link' ? latest.everyone : next.access === 'everyone';
      if (next.heldAccess === 'link' && next.access !== 'link') {
        await publish.mutateAsync({ enabled: false });
      }
      if (everyone !== latest.everyone || next.peopleChanged) {
        await share.mutateAsync({ everyone, users: next.users });
      }
      if (next.heldAccess !== 'link' && next.access === 'link') {
        await publish.mutateAsync({ enabled: true });
      }
      setDraft((now) => changesSince(now, sent));
    });

  return {
    audience,
    state,
    access,
    people,
    changed,
    /** At the cap: nobody else can be added until somebody is taken off. */
    full: people.length >= MAX_PEOPLE,
    busy: busy || state == null,
    /** A write is under way. */
    saving: busy,
    /** What is held is being read again: nothing is saved against an old answer. */
    fetching: held.isFetching,
    refetch: () => void held.refetch(),
    retryRead: readFailed ? () => void held.refetch() : undefined,
    /** The public link is on and past its end. */
    expired: publicPath != null && isExpired(state?.publicExpiresAt),
    failed,
    /** Where the artifact opens: the public address while the link is on, otherwise its page in the app. */
    copyUrl:
      state == null
        ? null
        : new URL(
            `${apiBaseUrl()}${publicPath ?? `/artifacts/${encodeURIComponent(slug)}`}`,
            window.location.origin,
          ).href,
    add: (person: ArtifactSharePerson) =>
      setDraft((now) =>
        applyPeopleChanges(heldPeople, now.people, idOf).length >= MAX_PEOPLE
          ? now
          : { ...now, people: addPeople(now.people, heldPeople, [person], idOf) },
      ),
    remove: (id: string) =>
      setDraft((now) => ({ ...now, people: removePerson(now.people, heldPeople, id, idOf) })),
    setAccess: (next: ArtifactAccess) => setDraft((now) => ({ ...now, access: next })),
    /** Renews the public link or removes its end, at once: it changes when it stops, not who it is for. */
    setExpiry: (expires: boolean) =>
      void attempt(() => publish.mutateAsync({ enabled: true, expires })),
    save,
    reset: () => {
      setDraft(UNTOUCHED);
      setFailed(false);
    },
  };
}
