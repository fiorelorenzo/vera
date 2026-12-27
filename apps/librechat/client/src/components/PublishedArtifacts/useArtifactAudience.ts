import { useState } from 'react';
import { useToastContext } from '@librechat/client';
import { apiBaseUrl, PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import type { ArtifactSharePerson } from './types';
import { useArtifactShare, usePublicLink, useShareArtifact } from './usePublishedArtifacts';
import { UNKNOWN_AUDIENCE, audienceOf, isExpired } from '~/components/Sharing/audience';
import type { Audience } from '~/components/Sharing/audience';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

/** The one access choice: who may open the artifact besides the people listed. */
export type ArtifactAccess = 'people' | 'everyone' | 'link';

/** The most people one artifact is shared with by name, as the artifacts service caps it. */
const MAX_PEOPLE = 50;

/** What was chosen and not saved; an absent field is what the server holds. */
type Draft = { access?: ArtifactAccess; people?: ArtifactSharePerson[] };

export const personPrincipal = (person: ArtifactSharePerson): TPrincipal => ({
  type: PrincipalType.USER,
  id: person.id,
  name: person.name,
  email: person.email,
});

/**
 * Who one artifact is shared with, as its owner is choosing it. Nothing is written until `save`, which closes the public link
 * first, then replaces the share, then opens the link: a failure part way never leaves it more open than what was chosen. The
 * server decides who may share at all.
 */
export default function useArtifactAudience(slug: string) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const held = useArtifactShare(slug, true);
  const share = useShareArtifact(slug);
  const publish = usePublicLink(slug);
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const state = held.data;
  const publicPath = state?.publicPath ?? null;
  let heldAccess: ArtifactAccess = 'people';
  if (publicPath != null) {
    heldAccess = 'link';
  } else if (state?.everyone === true) {
    heldAccess = 'everyone';
  }
  const heldPeople = state?.people ?? [];
  const access = draft.access ?? heldAccess;
  const people = draft.people ?? heldPeople;
  const users = people.map((person) => person.id);
  const peopleChanged =
    users.length !== heldPeople.length || heldPeople.some((person) => !users.includes(person.id));
  const changed = access !== heldAccess || peopleChanged;

  let audience: Audience = audienceOf({
    people: heldPeople.map(personPrincipal),
    everyone: state?.everyone === true,
    link: publicPath != null && !isExpired(state?.publicExpiresAt),
  });
  if (held.isError) {
    audience = { kind: 'failed', retry: () => void held.refetch() };
  } else if (state == null) {
    audience = UNKNOWN_AUDIENCE;
  }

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
      if (state == null) {
        return;
      }
      /* "Anyone with the link" says nothing about everyone inside, which stays as it was. */
      const everyone = access === 'link' ? state.everyone : access === 'everyone';
      if (heldAccess === 'link' && access !== 'link') {
        await publish.mutateAsync({ enabled: false });
      }
      if (everyone !== state.everyone || peopleChanged) {
        await share.mutateAsync({ everyone, users });
      }
      if (heldAccess !== 'link' && access === 'link') {
        await publish.mutateAsync({ enabled: true });
      }
      setDraft({});
    });

  return {
    audience,
    state,
    access,
    people,
    changed,
    busy: busy || state == null,
    /** A write is under way. */
    saving: busy,
    /** What is held is being read again: nothing is saved against an old answer. */
    fetching: held.isFetching,
    refetch: () => void held.refetch(),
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
      setDraft((now) => {
        const current = now.people ?? heldPeople;
        return current.length >= MAX_PEOPLE || current.some((p) => p.id === person.id)
          ? now
          : { ...now, people: [...current, person] };
      }),
    remove: (id: string) =>
      setDraft((now) => ({
        ...now,
        people: (now.people ?? heldPeople).filter((person) => person.id !== id),
      })),
    setAccess: (next: ArtifactAccess) => setDraft((now) => ({ ...now, access: next })),
    /** Renews the public link or removes its end, at once: it changes when it stops, not who it is for. */
    setExpiry: (expires: boolean) =>
      void attempt(() => publish.mutateAsync({ enabled: true, expires })),
    save,
    reset: () => {
      setDraft({});
      setFailed(false);
    },
  };
}
