import { useState } from 'react';
import type { ArtifactSharePerson, PublishedArtifactTicket } from './types';
import { OwnerRow, PersonRow, RemoveButton } from '~/components/Sharing/AudiencePeople';
import useArtifactAudience, { MAX_PEOPLE, personPrincipal } from './useArtifactAudience';
import PeoplePickerSearchItem from '~/components/Sharing/PeoplePicker/PeoplePickerSearchItem';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import AudienceFooter from '~/components/Sharing/AudienceFooter';
import AudiencePanel from '~/components/Sharing/AudiencePanel';
import AudienceFold from '~/components/Sharing/AudienceFold';
import AccessChoice from '~/components/Sharing/AccessChoice';
import GuestInvite from '~/components/Sharing/GuestInvite';
import LinkExpiry from '~/components/Sharing/LinkExpiry';
import { isShared } from '~/components/Sharing/audience';
import { useArtifactPeople } from './usePublishedArtifacts';
import { useLocalize } from '~/hooks';

/** How long a page's public link lasts when made or renewed: the artifacts service's `linkDays`. */
const PAGE_LINK_DAYS = 90;

/** Who sees one artifact besides its owner, and the panel that changes it: the owner's button beside its title. */
export default function ArtifactShare({ artifact }: { artifact: PublishedArtifactTicket }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const found = useArtifactPeople(artifact.slug, query.trim());
  const share = useArtifactAudience(artifact.slug);
  const { state, access, people, busy } = share;
  const chosenIds = new Set(people.map((person) => person.id));

  const toggle = (next: boolean) => {
    if (next) {
      share.refetch();
    } else {
      /* A save under way is seen through: what it answers belongs on screen. */
      if (share.saving) {
        return;
      }
      setQuery('');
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

  const expiry =
    access === 'link' && state?.publicPath != null ? (
      <LinkExpiry
        testId="artifact-share-expiry"
        until={state.publicExpiresAt}
        pageUntil={state.artifactExpiresAt}
        days={PAGE_LINK_DAYS}
        busy={busy}
        onChange={share.setExpiry}
      />
    ) : null;

  return (
    <AudiencePanel
      audience={share.audience}
      name={artifact.title}
      open={open}
      onOpenChange={toggle}
      testId="artifact-share"
      compact
      onRetryRead={share.retryRead}
      footer={
        <AudienceFooter
          testId="artifact-share"
          copyUrl={share.copyUrl}
          shared={isShared(share.audience)}
          disabled={share.fetching || share.retryRead != null || !share.changed}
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

      <SearchPicker
        options={(found.data ?? [])
          .filter((person) => !chosenIds.has(person.id))
          .map((person) => ({
            ...personPrincipal(person),
            email: detailOf(person) ?? person.email,
            key: person.id,
            value: person.id,
            person,
          }))}
        renderOptions={(option) => (
          <PeoplePickerSearchItem
            principal={option}
            data-testid={`artifact-share-add-${option.key}`}
          />
        )}
        query={query}
        onQueryChange={setQuery}
        onPick={(option) => share.add(option.person)}
        isLoading={query.trim().length >= 2 && found.isLoading}
        label={localize('com_artifacts_share_search')}
        labelClassName="sr-only"
        placeholder={localize('com_artifacts_share_search')}
      />
      {share.full ? (
        <p role="status" data-testid="artifact-share-limit" className="text-status-warning text-xs">
          {localize('com_audience_limit', { max: MAX_PEOPLE })}
        </p>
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

      {share.expired ? expiry : null}

      <AudienceFold>
        <GuestInvite
          kind="artifacts"
          chosenIds={[...chosenIds]}
          disabled={busy}
          onPick={(guest) =>
            share.add({ id: guest.id, name: guest.name, email: guest.email, guest: true })
          }
        />
        {share.expired ? null : expiry}
      </AudienceFold>
    </AudiencePanel>
  );
}
