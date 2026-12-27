import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ArtifactSharePerson, PublishedArtifactTicket } from './types';
import { OwnerRow, PersonRow, RemoveButton } from '~/components/Sharing/AudiencePeople';
import useArtifactAudience, { personPrincipal } from './useArtifactAudience';
import AudienceFooter from '~/components/Sharing/AudienceFooter';
import AudiencePanel from '~/components/Sharing/AudiencePanel';
import AudienceFold from '~/components/Sharing/AudienceFold';
import AccessChoice from '~/components/Sharing/AccessChoice';
import GuestInvite from '~/components/Sharing/GuestInvite';
import LinkExpiry from '~/components/Sharing/LinkExpiry';
import { isShared } from '~/components/Sharing/audience';
import { useArtifactPeople } from './usePublishedArtifacts';
import { useDebounce } from '~/hooks/Input';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const SEARCH_DELAY_MS = 250;
/** The most people one artifact is shared with by name, as the artifacts service caps it. */
const MAX_PEOPLE = 50;
/** How long a page's public link lasts when made or renewed: the artifacts service's `linkDays`. */
const PAGE_LINK_DAYS = 90;

/** Who sees one artifact besides its owner, and the panel that changes it: the owner's button beside its title. */
export default function ArtifactShare({ artifact }: { artifact: PublishedArtifactTicket }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounce(search.trim(), SEARCH_DELAY_MS);
  const found = useArtifactPeople(artifact.slug, query);
  const share = useArtifactAudience(artifact.slug);
  const { state, access, people, busy } = share;
  const chosenIds = new Set(people.map((person) => person.id));
  const matches = (found.data ?? []).filter((person) => !chosenIds.has(person.id));
  const searched = query.length >= 2 && found.isSuccess;

  const toggle = (next: boolean) => {
    if (!next) {
      setSearch('');
      share.reset();
    }
    setOpen(next);
  };

  const detailOf = (person: ArtifactSharePerson) => {
    if (person.email === '' || person.email === person.name) {
      return undefined;
    }
    return person.guest === true
      ? `${person.email} · ${localize('com_guest_invite_badge_short')}`
      : person.email;
  };

  return (
    <AudiencePanel
      audience={share.audience}
      name={artifact.title}
      open={open}
      onOpenChange={toggle}
      testId="artifact-share"
      footer={
        <AudienceFooter
          testId="artifact-share"
          copyUrl={share.copyUrl}
          shared={isShared(share.audience)}
          disabled={!share.changed}
          busy={busy}
          error={share.failed ? localize('com_artifacts_share_error') : null}
          onSubmit={share.save}
        />
      }
    >
      <ul
        data-testid="artifact-share-people"
        aria-label={localize('com_artifacts_share_people')}
        className="flex flex-col"
      >
        <OwnerRow testId="artifact-share-owner" />
        {people.map((person) => (
          <PersonRow
            key={person.id}
            principal={personPrincipal(person)}
            name={person.name}
            detail={detailOf(person)}
            testId={`artifact-share-person-${person.id}`}
          >
            <RemoveButton
              name={person.name}
              disabled={busy}
              onRemove={() => share.remove(person.id)}
              testId={`artifact-share-remove-${person.id}`}
            />
          </PersonRow>
        ))}
      </ul>

      <input
        type="search"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={localize('com_artifacts_share_search')}
        aria-label={localize('com_artifacts_share_search')}
        data-testid="artifact-share-search"
        className={cn(
          'border-border-medium bg-surface-primary text-text-primary min-h-10 w-full shrink-0 rounded-md border px-3 py-2 text-base max-md:min-h-11',
          'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
        )}
      />
      {searched && matches.length === 0 ? (
        <p className="text-text-secondary text-sm">{localize('com_artifacts_share_no_results')}</p>
      ) : null}
      {searched && matches.length > 0 ? (
        <ul data-testid="artifact-share-results" className="flex flex-col">
          {matches.map((person) => (
            <PersonRow
              key={person.id}
              principal={personPrincipal(person)}
              name={person.name}
              detail={detailOf(person)}
              testId={`artifact-share-found-${person.id}`}
            >
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={localize('com_artifacts_share_add', { name: person.name })}
                title={localize('com_artifacts_share_add', { name: person.name })}
                disabled={busy || people.length >= MAX_PEOPLE}
                onClick={() => {
                  setSearch('');
                  share.add(person);
                }}
                data-testid={`artifact-share-add-${person.id}`}
                className="size-9 shrink-0 max-md:size-11"
              >
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            </PersonRow>
          ))}
        </ul>
      ) : null}

      <AccessChoice
        label={localize('com_artifacts_share_access')}
        value={access}
        options={[
          { value: 'people', label: localize('com_artifacts_share_access_people') },
          { value: 'everyone', label: localize('com_artifacts_share_access_everyone') },
          { value: 'link', label: localize('com_artifacts_share_access_link') },
        ]}
        disabled={busy}
        onChange={share.setAccess}
        testId="artifact-share-access"
      />

      <p data-testid="artifact-share-sees" className="text-text-secondary text-xs">
        {localize(
          access === 'link' ? 'com_artifacts_share_access_link_help' : 'com_audience_sees_artifact',
        )}
      </p>

      <AudienceFold>
        <GuestInvite
          kind="artifacts"
          chosenIds={[...chosenIds]}
          disabled={busy}
          onPick={(guest) =>
            share.add({ id: guest.id, name: guest.name, email: guest.email, guest: true })
          }
        />
        {access === 'link' && state?.publicPath != null ? (
          <LinkExpiry
            testId="artifact-share-expiry"
            until={state.publicExpiresAt}
            pageUntil={state.artifactExpiresAt}
            days={PAGE_LINK_DAYS}
            busy={busy}
            onChange={share.setExpiry}
          />
        ) : null}
      </AudienceFold>
    </AudiencePanel>
  );
}
