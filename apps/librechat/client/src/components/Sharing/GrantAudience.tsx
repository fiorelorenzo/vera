import { useState } from 'react';
import { Alert, Checkbox, useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { PrincipalType, QueryKeys, ResourceType, SystemRoles } from 'librechat-data-provider';
import type { AccessRoleIds, TPrincipal } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useLocalize,
  useAuthContext,
  useCanSharePublic,
  usePeoplePickerPermissions,
} from '~/hooks';
import { LevelSelect, OwnerRow, PersonRow, levelsOf } from './AudiencePeople';
import TeamAudience, { isTeam, takenTeams, useTakeBackConfirm } from './TeamAudience';
import UnifiedPeopleSearch from './PeoplePicker/UnifiedPeopleSearch';
import PeoplePickerAdminSettings from './PeoplePickerAdminSettings';
import { UNKNOWN_AUDIENCE, audienceOf, isShared } from './audience';
import { permissionErrorKey } from './errors';
import { computeShareChanges, principalKey } from './shareChanges';
import usePrincipalName from './usePrincipalName';
import useGrantDraft from './useGrantDraft';
import AudienceFooter from './AudienceFooter';
import AudiencePanel from './AudiencePanel';
import AudienceFold from './AudienceFold';
import AccessChoice from './AccessChoice';

/**
 * Who sees a project or an agent, and the panel that changes it: people and roles with their level, everyone where the
 * person may, saved by one press. The server decides who may share; this only never offers it to anyone else.
 */
export default function GrantAudience({
  resourceType,
  resourceDbId,
  name,
  testId,
  copyUrl,
  sees,
  ownerRow = false,
  buttonClassName,
}: {
  resourceType: ResourceType;
  resourceDbId: string | null | undefined;
  name: string;
  testId: string;
  copyUrl: string;
  /** The one line on what the others will see. */
  sees: ReactNode;
  /** The owner is the record's own, not a grant, so it is listed on its own. */
  ownerRow?: boolean;
  buttonClassName?: string;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const principalName = usePrincipalName();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSharePublic = useCanSharePublic(resourceType);
  const isAdmin = user?.role === SystemRoles.ADMIN;
  const canEditInsights = resourceType === ResourceType.AGENT && isAdmin;
  const { hasPeoplePickerAccess, peoplePickerTypeFilter } = usePeoplePickerPermissions();
  const canManagePrincipals = hasPeoplePickerAccess || canEditInsights;

  const draft = useGrantDraft(resourceType, resourceDbId, {
    insights: canEditInsights,
    live: true,
  });
  const { config, allShares, isPublic, publicRole } = draft;
  /* TENANT-ONLY: teams have rows of their own, on a project alone among what this panel serves. */
  const takesTeams = resourceType === ResourceType.PROJECT;
  const taken = takenTeams(draft.currentShares, allShares);
  /* TENANT-ONLY: the team that owns the project, and whether this save would take it out of it. */
  const projectTeam = draft.permissionsData?.projectTeam;
  const leavesOwner = taken.some((share) => share.id === projectTeam?.owning?.id);
  const changes = computeShareChanges(draft.currentShares, allShares);
  /* That take-out is a save of its own: with anything else it is refused. */
  const twoSteps =
    leavesOwner &&
    (changes.updated.length > 0 ||
      changes.removed.length > 1 ||
      isPublic !== draft.currentIsPublic);
  const queryClient = useQueryClient();
  const takeBack = useTakeBackConfirm({
    returnsTo: leavesOwner ? projectTeam?.owning?.returnsTo : undefined,
    taken,
    draft: JSON.stringify([
      allShares.map((share) => [share.type, share.id, share.accessRoleId, share.viewInsights]),
      isPublic,
      publicRole,
    ]),
    save: () => void submit(),
    testId,
  });

  if (!resourceDbId || !config || !(canManagePrincipals || canSharePublic)) {
    return null;
  }

  const others = draft.currentShares.filter(
    (share) => !(share.type === PrincipalType.USER && share.id === user?.id),
  );
  let audience = audienceOf({ people: others, everyone: draft.currentIsPublic });
  const loading = !draft.permissionsData;
  const retry = () => void draft.refetchPermissions();
  if (loading) {
    audience = draft.permissionsError ? { kind: 'failed', retry } : UNKNOWN_AUDIENCE;
  }
  /* What is on screen stays when it cannot be read again; only saving against it waits. */
  const readFailed = !loading && draft.permissionsError != null;
  const levels = levelsOf(config);
  const busy = draft.saving;

  const toggle = (next: boolean) => {
    if (next) {
      void draft.refetchPermissions();
    } else {
      /* A save under way is seen through: what it answers belongs on screen. */
      if (busy) {
        return;
      }
      draft.reset();
      takeBack.cancel();
      setError(null);
    }
    setOpen(next);
  };

  const submit = async () => {
    setError(null);
    try {
      if (await draft.save()) {
        /* Giving a project away changes what its giver may do with it: the page reads it again. */
        if (takesTeams) {
          void queryClient.invalidateQueries([QueryKeys.project, resourceDbId]);
          void queryClient.invalidateQueries([QueryKeys.projects]);
        }
        showToast({ message: localize('com_ui_permissions_updated_success'), status: 'success' });
      }
    } catch (failure) {
      console.error('Error updating permissions:', failure);
      const message = localize(permissionErrorKey(failure));
      setError(message);
      showToast({ message, status: 'error' });
    }
  };

  const setTeam = (team: TPrincipal, role: AccessRoleIds | undefined) => {
    const key = principalKey(team);
    if (role == null) {
      draft.remove(key);
      return;
    }
    if (!allShares.some((share) => principalKey(share) === key)) {
      draft.add([team]);
    }
    draft.setRole(key, role);
  };

  return (
    <AudiencePanel
      audience={audience}
      name={name}
      open={open}
      onOpenChange={toggle}
      testId={testId}
      buttonClassName={buttonClassName}
      onRetryRead={readFailed ? retry : undefined}
      footer={
        takeBack.confirm ?? (
          <AudienceFooter
            testId={testId}
            copyUrl={copyUrl}
            shared={isShared(audience)}
            disabled={
              loading || readFailed || draft.isFetchingPermissions || !draft.canSave || twoSteps
            }
            busy={busy}
            error={error}
            onSubmit={takeBack.press}
            focus={takeBack.returnTo}
          />
        )
      }
    >
      {canManagePrincipals ? (
        <>
          <ul data-testid={`${testId}-people`} className="flex flex-col">
            {ownerRow ? <OwnerRow testId={`${testId}-owner`} /> : null}
            {allShares
              .filter((share) => !isTeam(share))
              .map((share) => {
                const key = principalKey(share);
                const label = principalName(share);
                return (
                  <PersonRow
                    key={key}
                    principal={share}
                    name={label}
                    detail={
                      share.type === PrincipalType.ROLE
                        ? localize('com_chat_share_role_detail')
                        : share.email
                    }
                    testId={`${testId}-person-${key}`}
                  >
                    <LevelSelect
                      levels={levels}
                      value={share.accessRoleId}
                      label={localize('com_audience_level', { name: label })}
                      disabled={busy}
                      onChange={(role) => draft.setRole(key, role)}
                      onRemove={() => draft.remove(key)}
                      testId={`${testId}-level-${key}`}
                    />
                  </PersonRow>
                );
              })}
          </ul>
          {!draft.hasAtLeastOneOwner && draft.hasChanges ? (
            <Alert variant="error">{localize('com_ui_at_least_one_owner_required')}</Alert>
          ) : null}
          <UnifiedPeopleSearch
            onAddPeople={draft.add}
            typeFilter={peoplePickerTypeFilter}
            excludeIds={allShares.map((share) => share.idOnTheSource)}
            label={localize('com_chat_share_search')}
            placeholder={localize('com_chat_share_search')}
          />
        </>
      ) : null}

      {takesTeams ? (
        <TeamAudience
          held={draft.currentShares}
          chosen={allShares}
          levels={levels}
          disabled={busy || loading}
          everyone={isPublic}
          project={projectTeam ?? { detaches: false }}
          onSet={setTeam}
          testId={testId}
        />
      ) : null}
      {twoSteps ? (
        <p
          role="status"
          data-testid={`${testId}-two-steps`}
          className="text-text-secondary text-xs"
        >
          {localize('com_audience_team_one_step', { team: projectTeam?.owning?.name ?? '' })}
        </p>
      ) : null}

      {canSharePublic ? (
        <div className="flex flex-col gap-2">
          <AccessChoice
            label={localize('com_chat_share_access')}
            value={isPublic ? 'everyone' : 'people'}
            options={[
              { value: 'people', label: localize('com_chat_share_access_people') },
              { value: 'everyone', label: localize('com_artifacts_share_access_everyone') },
            ]}
            disabled={busy || loading}
            onChange={(next) => draft.togglePublic(next === 'everyone')}
            testId={`${testId}-access`}
          />
          {isPublic ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-text-secondary text-xs">
                {localize('com_audience_level_everyone')}
              </span>
              <LevelSelect
                levels={levels}
                value={publicRole}
                label={localize('com_audience_level_everyone')}
                disabled={busy}
                onChange={draft.choosePublicRole}
                testId={`${testId}-everyone-level`}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* What "they" will find, not said while the last of them is being taken away. */}
      {isPublic ||
      !isShared(audience) ||
      allShares.some((share) => !(share.type === PrincipalType.USER && share.id === user?.id)) ? (
        <p data-testid={`${testId}-sees`} className="text-text-secondary text-xs">
          {sees}
        </p>
      ) : null}

      {isAdmin ? (
        <AudienceFold>
          {canEditInsights && allShares.length > 0 ? (
            <fieldset className="flex flex-col">
              <legend className="text-text-primary text-sm font-semibold">
                {localize('com_ui_view_agent_insights')}
              </legend>
              <p className="text-text-secondary text-xs">
                {localize('com_ui_view_agent_insights_description')}
              </p>
              {allShares.map((share) => {
                const key = principalKey(share);
                const automatic = share.isAdmin === true;
                return (
                  <label
                    key={key}
                    className="text-text-primary flex min-h-9 cursor-pointer items-center gap-2 text-sm max-md:min-h-11"
                  >
                    <Checkbox
                      checked={automatic || share.viewInsights === true}
                      disabled={automatic || busy}
                      onCheckedChange={(checked) => draft.setInsights(key, checked === true)}
                      aria-label={`${localize('com_ui_view_agent_insights')}: ${principalName(share)}`}
                      data-testid={`${testId}-insights-${key}`}
                    />
                    <span className="min-w-0 truncate">{principalName(share)}</span>
                    {automatic ? (
                      <span className="text-text-secondary text-xs">
                        {localize('com_ui_view_agent_insights_admin_description')}
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </fieldset>
          ) : null}
          <div>
            <PeoplePickerAdminSettings />
          </div>
        </AudienceFold>
      ) : null}
    </AudiencePanel>
  );
}
