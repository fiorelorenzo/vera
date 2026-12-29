import { useState } from 'react';
import { useToastContext } from '@librechat/client';
import { AccessRoleIds, apiBaseUrl, PrincipalType } from 'librechat-data-provider';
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
type Draft = {
  people: PeopleChanges<ArtifactSharePerson>;
  access?: ArtifactAccess;
  /** The link chosen where "everyone" is a row of its own: it says nothing about everyone inside. */
  link?: boolean;
  /** Said apart from `access` where "everyone" is a row of its own, the installation's team. */
  everyone?: boolean;
  /** The teams taken away. */
  removedTeams?: string[];
};

const UNTOUCHED: Draft = { people: NO_PEOPLE_CHANGES };

const idOf = (person: ArtifactSharePerson) => person.id;

export const personPrincipal = (person: ArtifactSharePerson): TPrincipal => ({
  type: PrincipalType.USER,
  id: person.id,
  name: person.name,
  email: person.email,
});

export const teamPrincipal = (team: { id: string; name: string }): TPrincipal => ({
  type: PrincipalType.TEAM,
  id: team.id,
  name: team.name,
  accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
});

/** What "everyone inside" becomes: said for itself, else by the access chosen; "anyone with the link" leaves it as it was. */
function everyoneOf(held: boolean, draft: Draft): boolean {
  if (draft.everyone !== undefined) {
    return draft.everyone;
  }
  if (draft.access === undefined || draft.access === 'link') {
    return held;
  }
  return draft.access === 'everyone';
}

/** The one access choice as it stands: the link chosen on its own wins over what the server holds. */
function accessOf(held: ArtifactAccess, draft: Draft): ArtifactAccess {
  if (draft.link === undefined) {
    return draft.access ?? held;
  }
  return draft.link ? 'link' : 'people';
}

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
  const heldTeams = state?.teams ?? [];
  const teams = heldTeams.filter((team) => !draft.removedTeams?.includes(team.id));
  const heldEveryone = state?.everyone === true;
  return {
    heldTeams,
    teams,
    teamsChanged: teams.length !== heldTeams.length,
    heldEveryone,
    everyone: everyoneOf(heldEveryone, draft),
    heldPeople,
    heldAccess,
    access: accessOf(heldAccess, draft),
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
  const {
    heldPeople,
    heldAccess,
    access,
    people,
    peopleChanged,
    heldTeams,
    teams,
    teamsChanged,
    heldEveryone,
    everyone,
  } = chosenFrom(state, draft);
  const changed =
    peopleChanged ||
    teamsChanged ||
    everyone !== heldEveryone ||
    (access === 'link') !== (heldAccess === 'link');

  let audience: Audience = audienceOf({
    people: [...heldTeams.map(teamPrincipal), ...heldPeople.map(personPrincipal)],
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
      if (next.heldAccess === 'link' && next.access !== 'link') {
        await publish.mutateAsync({ enabled: false });
      }
      if (next.everyone !== latest.everyone || next.peopleChanged || next.teamsChanged) {
        await share.mutateAsync({
          everyone: next.everyone,
          users: next.users,
          ...(next.teamsChanged && { teams: next.teams.map((team) => team.id) }),
        });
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
    heldPeople,
    heldTeams,
    teams,
    heldEveryone,
    everyone,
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
    /** For the panel with teams, where "everyone" is the installation's team's row and `access` only says whether a link is on. */
    setEveryone: (next: boolean) => setDraft((now) => ({ ...now, everyone: next })),
    /** The link alone, where "everyone" is a row: what is inside stays as the server holds it, or as the row chose it. */
    setLink: (link: boolean) => setDraft((now) => ({ ...now, link })),
    removeTeam: (id: string) =>
      setDraft((now) => ({
        ...now,
        removedTeams: [...new Set([...(now.removedTeams ?? []), id])],
      })),
    restoreTeam: (id: string) =>
      setDraft((now) => ({
        ...now,
        removedTeams: now.removedTeams?.filter((each) => each !== id),
      })),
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
