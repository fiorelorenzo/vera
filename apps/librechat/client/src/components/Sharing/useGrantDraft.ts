import { useState } from 'react';
import type { AccessRoleIds, ResourceType, TPrincipal } from 'librechat-data-provider';
import {
  NO_PEOPLE_CHANGES,
  addPeople,
  applyPeopleChanges,
  changePerson,
  removePerson,
  changesSince,
} from './audienceDraft';
import { computeShareChanges, principalKey } from './shareChanges';
import { useResourcePermissionState } from '~/hooks';
import { LIVE_AUDIENCE_QUERY } from './audience';
import type { PeopleChanges } from './audienceDraft';

/** What was changed and not saved; an absent choice is what the server holds. */
type Draft = {
  people: PeopleChanges<TPrincipal>;
  isPublic?: boolean;
  publicRole?: AccessRoleIds;
};

const UNTOUCHED: Draft = { people: NO_PEOPLE_CHANGES };

/**
 * The grants of one resource as they are being edited: the people, roles and groups, and whether everyone has it. Nothing is
 * written until `save`, which sends one request with what changed; `reset` drops what was not saved.
 */
export default function useGrantDraft(
  resourceType: ResourceType,
  resourceDbId: string | null | undefined,
  {
    insights,
    live = false,
  }: {
    insights: boolean;
    /** The grants are on screen all the time, not only while a dialog is open. */
    live?: boolean;
  },
) {
  const permissions = useResourcePermissionState(
    resourceType,
    resourceDbId,
    live ? LIVE_AUDIENCE_QUERY : undefined,
  );
  const {
    config,
    refetchPermissions,
    updatePermissionsMutation,
    currentShares,
    currentIsPublic,
    currentPublicRole,
  } = permissions;

  const [draft, setDraft] = useState<Draft>(UNTOUCHED);
  const [saving, setSaving] = useState(false);

  const allShares = applyPeopleChanges(currentShares, draft.people, principalKey);
  const isPublic = draft.isPublic ?? currentIsPublic;
  const publicRole = draft.publicRole ?? currentPublicRole;

  const editPeople = (next: (people: Draft['people']) => Draft['people']) =>
    setDraft((now) => ({ ...now, people: next(now.people) }));
  const add = (picked: TPrincipal[]) =>
    editPeople((people) =>
      addPeople(
        people,
        currentShares,
        picked.map((share) => ({
          ...share,
          accessRoleId: config?.defaultViewerRoleId,
          ...(insights ? { viewInsights: false } : {}),
        })),
        principalKey,
      ),
    );
  const remove = (key: string) =>
    editPeople((people) => removePerson(people, currentShares, key, principalKey));
  const setRole = (key: string, accessRoleId: AccessRoleIds) =>
    editPeople((people) => changePerson(people, key, { accessRoleId }));
  const setInsights = (key: string, viewInsights: boolean) =>
    editPeople((people) => changePerson(people, key, { viewInsights }));
  const togglePublic = (value: boolean) =>
    setDraft((now) => ({
      ...now,
      isPublic: value,
      publicRole: value ? now.publicRole : undefined,
    }));
  const choosePublicRole = (role: AccessRoleIds) =>
    setDraft((now) => ({ ...now, publicRole: role }));

  /* Keyed by stable `id`, so the same principal is never granted and revoked at once: see computeShareChanges. */
  const { updated, removed } = computeShareChanges(currentShares, allShares);
  const publicChanged =
    isPublic !== currentIsPublic || (isPublic && publicRole !== currentPublicRole);
  const hasChanges = updated.length > 0 || removed.length > 0 || publicChanged;
  /** At least one owner, a user, group or everyone with the owner role; a resource whose owner is not a grant needs none. */
  const hasAtLeastOneOwner =
    config?.defaultOwnerRoleId == null ||
    allShares.some((share) => share.accessRoleId === config?.defaultOwnerRoleId) ||
    (isPublic && publicRole === config?.defaultOwnerRoleId);
  const canSave = hasChanges && hasAtLeastOneOwner;

  /** Writes what changed; answers false when there was nothing at all to write. Throws what the request threw. */
  const save = async (): Promise<boolean> => {
    if (!resourceDbId || !hasChanges) {
      return false;
    }
    const sent = draft;
    setSaving(true);
    try {
      await updatePermissionsMutation.mutateAsync({
        resourceType,
        resourceId: resourceDbId,
        data: {
          updated,
          removed,
          ...(publicChanged ? { public: isPublic } : {}),
          ...(publicChanged && isPublic ? { publicAccessRoleId: publicRole } : {}),
        },
      });
      /* The server's own answer is read before the changes are dropped, so the list never goes back in between. An edit
         made meanwhile stays, without what was just written. */
      await refetchPermissions();
      setDraft((now) => changesSince(now, sent));
    } finally {
      setSaving(false);
    }
    return true;
  };

  return {
    ...permissions,
    allShares,
    isPublic,
    publicRole,
    hasChanges,
    hasAtLeastOneOwner,
    canSave,
    saving,
    add,
    remove,
    setRole,
    setInsights,
    togglePublic,
    choosePublicRole,
    save,
    reset: () => setDraft(UNTOUCHED),
  };
}
