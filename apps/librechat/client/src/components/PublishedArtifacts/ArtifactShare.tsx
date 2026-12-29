import { useState } from 'react';
import { AccessRoleIds } from 'librechat-data-provider';
import type { ArtifactSharePerson, PublishedArtifactTicket } from './types';
import { OwnerRow, PersonRow, RemoveButton } from '~/components/Sharing/AudiencePeople';
import useArtifactAudience, {
  MAX_PEOPLE,
  personPrincipal,
  teamPrincipal,
} from './useArtifactAudience';
import PeoplePickerSearchItem from '~/components/Sharing/PeoplePicker/PeoplePickerSearchItem';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import AudienceFooter from '~/components/Sharing/AudienceFooter';
import AudiencePanel from '~/components/Sharing/AudiencePanel';
import AudienceFold from '~/components/Sharing/AudienceFold';
import AccessChoice from '~/components/Sharing/AccessChoice';
import GuestInvite from '~/components/Sharing/GuestInvite';
import LinkExpiry from '~/components/Sharing/LinkExpiry';
import { isShared } from '~/components/Sharing/audience';
import TeamAudience, { takenTeams, useTakeBackConfirm } from '~/components/Sharing/TeamAudience';
import { useArtifactPeople } from './usePublishedArtifacts';
import { useTeams } from '~/data-provider/Teams';
import { useLocalize } from '~/hooks';

/** How long a page's public link lasts when made or renewed: the artifacts service's `linkDays`. */
const PAGE_LINK_DAYS = 90;

/** An artifact is only ever read. */
const TEAM_LEVELS = [
  { id: AccessRoleIds.SHARED_LINK_VIEWER, label: 'com_audience_level_read' as const },
];

/** Who sees one artifact besides its owner, and the panel that changes it: the owner's button beside its title. */
export default function ArtifactShare({ artifact }: { artifact: PublishedArtifactTicket }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const found = useArtifactPeople(artifact.slug, query.trim());
  const share = useArtifactAudience(artifact.slug);
  const { state, access, people, busy } = share;
  const chosenIds = new Set(people.map((person) => person.id));
  /* TENANT-ONLY: with teams, "everyone" is the row of the installation's own, and the choice below is only about the link. */
  const home = useTeams()?.teams.find((team) => team.kind === 'home');
  const principalsOf = (teams: typeof share.teams, everyone: boolean, named: typeof people) => [
    ...teams.map(teamPrincipal),
    ...(home != null && everyone ? [teamPrincipal(home)] : []),
    ...named.map(personPrincipal),
  ];
  const held = principalsOf(share.heldTeams, share.heldEveryone, share.heldPeople);
  const chosen = principalsOf(share.teams, share.everyone, people);
  const takeBack = useTakeBackConfirm({
    taken: takenTeams(held, chosen),
    draft: JSON.stringify([chosen.map((each) => each.id), access, share.everyone]),
    save: () => void share.save(),
    testId: 'artifact-share',
  });
  const setTeam = (team: { id?: string }, read: boolean) => {
    const id = String(team.id);
    if (id === home?.id) {
      share.setEveryone(read);
    } else if (read) {
      share.restoreTeam(id);
    } else {
      share.removeTeam(id);
    }
  };
  let accessShown = access;
  if (home != null && access === 'everyone') {
    accessShown = 'people';
  }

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
      takeBack.cancel();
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
        takeBack.confirm ?? (
          <AudienceFooter
            testId="artifact-share"
            copyUrl={share.copyUrl}
            shared={isShared(share.audience)}
            disabled={share.fetching || share.retryRead != null || !share.changed}
            busy={busy}
            error={share.failed ? localize('com_artifacts_share_error') : null}
            onSubmit={takeBack.press}
            focus={takeBack.returnTo}
          />
        )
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

      <TeamAudience
        held={held}
        chosen={chosen}
        levels={TEAM_LEVELS}
        /* Nothing gives a page to a made team yet: only the installation's own is offered beside those that have it. */
        offers={(team) => team.kind === 'home'}
        disabled={busy}
        everyone={access === 'link'}
        onSet={(team, role) => setTeam(team, role != null)}
        testId="artifact-share"
      />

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
        value={accessShown}
        options={[
          {
            value: 'people',
            /* With the installation's row above, this choice speaks of the link alone. */
            label: localize(
              home == null
                ? 'com_artifacts_share_access_people'
                : 'com_artifacts_share_access_no_link',
            ),
          },
          ...(home == null
            ? [
                {
                  value: 'everyone' as const,
                  label: localize('com_artifacts_share_access_everyone'),
                },
              ]
            : []),
          { value: 'link', label: localize('com_artifacts_share_access_link') },
        ]}
        disabled={busy}
        onChange={(next) => (home == null ? share.setAccess(next) : share.setLink(next === 'link'))}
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
