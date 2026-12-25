import { useEffect, useState } from 'react';
import { apiBaseUrl } from 'librechat-data-provider';
import { Check, Copy, Plus, Share2, X } from 'lucide-react';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@librechat/client';
import type { ArtifactSharePerson, ArtifactShareState, PublishedArtifactTicket } from './types';
import {
  useArtifactPeople,
  useArtifactShare,
  usePublicLink,
  useShareArtifact,
} from './usePublishedArtifacts';
import GuestInvite from '~/components/Sharing/GuestInvite';
import LinkExpiry from '~/components/Sharing/LinkExpiry';
import { useDebounce } from '~/hooks/Input';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const SEARCH_DELAY_MS = 250;
const COPIED_MS = 2000;

/** The one access choice: who may open the artifact besides the people listed. */
type Access = 'people' | 'everyone' | 'link';
const ACCESS: Record<Access, { label: TranslationKeys; help: TranslationKeys }> = {
  people: {
    label: 'com_artifacts_share_access_people',
    help: 'com_artifacts_share_access_people_help',
  },
  everyone: {
    label: 'com_artifacts_share_access_everyone',
    help: 'com_artifacts_share_access_everyone_help',
  },
  link: {
    label: 'com_artifacts_share_access_link',
    help: 'com_artifacts_share_access_link_help',
  },
};

function Person({
  person,
  label,
  icon,
  disabled,
  onPick,
  testId,
}: {
  person: ArtifactSharePerson;
  label: string;
  icon: 'add' | 'remove';
  disabled: boolean;
  onPick: () => void;
  testId: string;
}) {
  const localize = useLocalize();
  const Icon = icon === 'add' ? Plus : X;
  return (
    <li className="border-border-light flex min-h-11 items-center gap-3 border-b last:border-b-0">
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate text-sm font-medium">{person.name}</span>
        {person.email !== '' && person.email !== person.name ? (
          <span className="text-text-secondary block truncate text-xs">
            {person.email}
            {person.guest === true ? ` · ${localize('com_guest_invite_badge_short')}` : ''}
          </span>
        ) : null}
      </span>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={onPick}
        data-testid={testId}
        className="size-9 shrink-0"
      >
        <Icon className="size-4" aria-hidden="true" />
      </Button>
    </li>
  );
}

/** How long a page's public link lasts when made or renewed: the artifacts service's `linkDays`. */
const PAGE_LINK_DAYS = 90;

/**
 * Who sees one artifact besides its owner: the owner's button in the viewer's bar and the dialog it opens. Everything is
 * saved as it is changed, one request that replaces the whole share and answers the new one, so there is no Save and nothing to
 * lose; the line under the title says in words what is true now. The server decides who may share at all, this only never offers
 * the control to anyone else.
 */
export default function ArtifactShare({ artifact }: { artifact: PublishedArtifactTicket }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounce(search.trim(), SEARCH_DELAY_MS);
  const held = useArtifactShare(artifact.slug, open);
  const people = useArtifactPeople(artifact.slug, query);
  const save = useShareArtifact(artifact.slug);
  const publish = usePublicLink(artifact.slug);
  const [copied, setCopied] = useState(false);
  const state: ArtifactShareState | undefined = held.data;
  const chosen = state?.people ?? [];
  const chosenIds = new Set(chosen.map((p) => p.id));
  const busy = save.isLoading || publish.isLoading || state == null;
  /** Where the public link opens, absolute so what is copied works anywhere. */
  const publicPath = state?.publicPath ?? null;
  const publicUrl =
    publicPath == null
      ? null
      : new URL(`${apiBaseUrl()}${publicPath}`, window.location.origin).href;
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  /** What Copy link copies: the public address while the link is on, otherwise where the artifact opens in the app. */
  const copyUrl =
    publicUrl ??
    new URL(
      `${apiBaseUrl()}/artifacts/${encodeURIComponent(artifact.slug)}`,
      window.location.origin,
    ).href;
  const copy = () => {
    navigator.clipboard
      .writeText(copyUrl)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };
  let access: Access = 'people';
  if (publicPath != null) {
    access = 'link';
  } else if (state?.everyone === true) {
    access = 'everyone';
  }
  const users = chosen.map((p) => p.id);
  /** Picks who else may open it. Leaving "Anyone with the link" turns the public link off first, one request after the other. */
  const pick = (next: Access) => {
    if (next === access) {
      return;
    }
    if (next === 'link') {
      publish.mutate({ enabled: true });
      return;
    }
    const everyone = next === 'everyone';
    if (access === 'link') {
      publish.mutate(
        { enabled: false },
        {
          onSuccess: () => {
            if ((state?.everyone ?? false) !== everyone) {
              save.mutate({ everyone, users });
            }
          },
        },
      );
      return;
    }
    save.mutate({ everyone, users });
  };
  const found = (people.data ?? []).filter((p) => !chosenIds.has(p.id));

  const change = (next: { everyone: boolean; users: string[] }) => save.mutate(next);
  const searched = query.length >= 2 && people.isSuccess;
  const results =
    searched && found.length === 0 ? (
      <p className="text-text-secondary py-2 text-sm">
        {localize('com_artifacts_share_no_results')}
      </p>
    ) : null;
  const matches = searched && found.length > 0 ? found : [];
  const summary = (() => {
    if (state == null) {
      return '\u00a0';
    }
    if (state.publicPath != null) {
      return localize('com_artifacts_share_state_public');
    }
    if (state.everyone) {
      return localize('com_artifacts_share_state_everyone');
    }
    if (chosen.length === 0) {
      return localize('com_artifacts_share_state_private');
    }
    return localize(
      chosen.length === 1
        ? 'com_artifacts_share_state_people_one'
        : 'com_artifacts_share_state_people_other',
      { count: chosen.length },
    );
  })();

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={() => setOpen(true)}
        aria-label={localize('com_artifacts_share')}
        data-testid="artifact-share"
      >
        <Share2 className="h-4 w-4" aria-hidden="true" />
        <span className="hidden sm:inline">{localize('com_artifacts_share')}</span>
      </Button>
      <OGDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setSearch('');
          }
        }}
      >
        <OGDialogContent
          title={localize('com_artifacts_share_title', { title: artifact.title })}
          className="bg-surface-dialog text-text-primary w-11/12 max-w-lg"
          data-testid="artifact-share-dialog"
        >
          <OGDialogHeader>
            <OGDialogTitle>
              {localize('com_artifacts_share_title', { title: artifact.title })}
            </OGDialogTitle>
          </OGDialogHeader>
          <p className="text-text-secondary text-sm">{localize('com_artifacts_share_intro')}</p>
          <p
            role="status"
            data-testid="artifact-share-summary"
            className="text-text-primary flex min-h-5 items-center gap-1.5 text-sm font-medium"
          >
            {state != null && (state.everyone || chosen.length > 0 || state.publicPath != null) ? (
              <Check className="text-status-success size-4 shrink-0" aria-hidden="true" />
            ) : null}
            {summary}
          </p>

          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={localize('com_artifacts_share_search')}
            aria-label={localize('com_artifacts_share_search')}
            data-testid="artifact-share-search"
            className={cn(
              'border-border-medium bg-surface-primary text-text-primary w-full rounded-md border px-3 py-2 text-base',
              'motion-safe:transition-colors motion-safe:[transition-duration:120ms]',
              'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
            )}
          />
          {results}
          {matches.length > 0 ? (
            <ul data-testid="artifact-share-results" className="flex flex-col">
              {matches.map((person) => (
                <Person
                  key={person.id}
                  person={person}
                  icon="add"
                  label={localize('com_artifacts_share_add', { name: person.name })}
                  disabled={busy || chosen.length >= 50}
                  testId={`artifact-share-add-${person.id}`}
                  onPick={() => {
                    setSearch('');
                    change({
                      everyone: state?.everyone ?? false,
                      users: [...users, person.id],
                    });
                  }}
                />
              ))}
            </ul>
          ) : null}

          <div>
            <h3 className="text-text-primary text-sm font-semibold">
              {localize('com_artifacts_share_people')}
            </h3>
            <ul data-testid="artifact-share-people" className="mt-1 flex flex-col">
              <li
                data-testid="artifact-share-owner"
                className="border-border-light text-text-primary flex min-h-11 items-center border-b text-sm font-medium last:border-b-0"
              >
                {localize('com_artifacts_share_owner')}
              </li>
              {chosen.map((person) => (
                <Person
                  key={person.id}
                  person={person}
                  icon="remove"
                  label={localize('com_artifacts_share_remove', { name: person.name })}
                  disabled={busy}
                  testId={`artifact-share-remove-${person.id}`}
                  onPick={() =>
                    change({
                      everyone: state?.everyone ?? false,
                      users: users.filter((id) => id !== person.id),
                    })
                  }
                />
              ))}
            </ul>
          </div>

          <GuestInvite
            kind="artifacts"
            chosenIds={chosen.map((p) => p.id)}
            disabled={busy}
            onPick={(guest) =>
              chosenIds.has(guest.id)
                ? undefined
                : change({ everyone: state?.everyone ?? false, users: [...users, guest.id] })
            }
          />

          <div className="border-border-light flex flex-col gap-2 border-t pt-3">
            <h3
              id={`${artifact.slug}-share-access`}
              className="text-text-primary text-sm font-semibold"
            >
              {localize('com_artifacts_share_access')}
            </h3>
            <Select value={access} onValueChange={(next) => pick(next as Access)} disabled={busy}>
              <SelectTrigger
                aria-labelledby={`${artifact.slug}-share-access`}
                data-testid="artifact-share-access"
                className="h-11 w-full"
              >
                <SelectValue>{localize(ACCESS[access].label)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(ACCESS) as Access[]).map((choice) => (
                  <SelectItem
                    key={choice}
                    value={choice}
                    data-testid={`artifact-share-access-${choice}`}
                  >
                    {localize(ACCESS[choice].label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p data-testid="artifact-share-access-help" className="text-text-secondary text-xs">
              {localize(ACCESS[access].help)}
            </p>
            {publicPath != null ? (
              <LinkExpiry
                testId="artifact-share-expiry"
                until={state?.publicExpiresAt}
                pageUntil={state?.artifactExpiresAt}
                days={PAGE_LINK_DAYS}
                busy={busy}
                onChange={(expires) => publish.mutate({ enabled: true, expires })}
              />
            ) : null}
          </div>

          {save.isError || held.isError || publish.isError ? (
            <p
              role="alert"
              data-testid="artifact-share-error"
              className="text-status-error text-sm"
            >
              {localize('com_artifacts_share_error')}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={state == null}
              onClick={copy}
              data-testid="artifact-share-copy"
            >
              {copied ? (
                <Check className="size-4" aria-hidden="true" />
              ) : (
                <Copy className="size-4" aria-hidden="true" />
              )}
              <span>
                {localize(copied ? 'com_artifacts_share_copied' : 'com_artifacts_share_copy')}
              </span>
            </Button>
            <Button
              type="button"
              variant="submit"
              className="min-h-11 px-4 font-semibold"
              onClick={() => setOpen(false)}
              data-testid="artifact-share-done"
            >
              {localize('com_artifacts_share_done')}
            </Button>
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
