import { useEffect, useState } from 'react';
import type { AccessRoleIds, ResourceType, TPrincipal } from 'librechat-data-provider';
import { computeShareChanges, dedupeNewShares, principalKey } from './shareChanges';
import { useResourcePermissionState } from '~/hooks';
import { LIVE_AUDIENCE_QUERY } from './audience';

/**
 * The grants of one resource as they are being edited: the people, roles and groups, and whether everyone has it. Nothing is
 * written until `save`, which sends one request with what changed; `reset` drops what was not saved.
 */
export default function useGrantDraft(
  resourceType: ResourceType,
  resourceDbId: string | null | undefined,
  open: boolean,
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
    open,
    live ? LIVE_AUDIENCE_QUERY : undefined,
  );
  const {
    config,
    permissionsData,
    updatePermissionsMutation,
    currentShares,
    currentIsPublic,
    currentPublicRole,
    isPublic,
    setIsPublic,
    publicRole,
    setPublicRole,
  } = permissions;

  /** The unified list of the existing and the newly added. */
  const [allShares, setAllShares] = useState<TPrincipal[]>([]);
  const [hasChanges, setHasChanges] = useState(false);

  useEffect(() => {
    if (permissionsData && open) {
      const shares = permissionsData.principals || [];
      setAllShares(shares.map((share) => ({ ...share, isExisting: true })));
      setHasChanges(false);
    }
  }, [permissionsData, open]);

  const change = (next: (shares: TPrincipal[]) => TPrincipal[]) => {
    setAllShares(next);
    setHasChanges(true);
  };
  const patch = (key: string, values: Partial<TPrincipal>) =>
    change((shares) =>
      shares.map((share) => (principalKey(share) === key ? { ...share, ...values } : share)),
    );

  const add = (picked: TPrincipal[]) => {
    const added = dedupeNewShares(allShares, picked);
    if (!added.length) {
      return;
    }
    change((shares) => [
      ...shares,
      ...added.map((share) => ({
        ...share,
        accessRoleId: config?.defaultViewerRoleId,
        ...(insights ? { viewInsights: false } : {}),
        isExisting: false,
      })),
    ]);
  };
  const remove = (key: string) =>
    change((shares) => shares.filter((share) => principalKey(share) !== key));
  const setRole = (key: string, accessRoleId: AccessRoleIds) => patch(key, { accessRoleId });
  const setInsights = (key: string, viewInsights: boolean) => patch(key, { viewInsights });

  const togglePublic = (value: boolean) => {
    setIsPublic(value);
    setHasChanges(true);
    if (!value) {
      setPublicRole(config?.defaultViewerRoleId);
    }
  };
  const choosePublicRole = (role: AccessRoleIds) => {
    setPublicRole(role);
    setHasChanges(true);
  };

  /** At least one owner, a user, group or everyone with the owner role; a resource whose owner is not a grant needs none. */
  const hasAtLeastOneOwner =
    config?.defaultOwnerRoleId == null ||
    allShares.some((share) => share.accessRoleId === config?.defaultOwnerRoleId) ||
    (isPublic && publicRole === config?.defaultOwnerRoleId);
  const hasPublicChanges = isPublic !== currentIsPublic || publicRole !== currentPublicRole;
  const canSave = (hasChanges || hasPublicChanges) && !(hasChanges && !hasAtLeastOneOwner);

  /** Writes what changed; answers false when there was nothing at all to write. Throws what the request threw. */
  const save = async (): Promise<boolean> => {
    if (!resourceDbId || (!allShares.length && !isPublic && !hasChanges)) {
      return false;
    }
    /* Keyed by stable `id`, so the same principal is never granted and revoked at once: see computeShareChanges. */
    const { updated, removed } = computeShareChanges(currentShares, allShares);
    const sendPublicUpdate =
      isPublic !== currentIsPublic || (isPublic && publicRole !== currentPublicRole);
    await updatePermissionsMutation.mutateAsync({
      resourceType,
      resourceId: resourceDbId,
      data: {
        updated,
        removed,
        ...(sendPublicUpdate ? { public: isPublic } : {}),
        ...(sendPublicUpdate && isPublic ? { publicAccessRoleId: publicRole } : {}),
      },
    });
    setHasChanges(false);
    return true;
  };

  const reset = () => {
    const shares = permissionsData?.principals || [];
    setAllShares(shares.map((share) => ({ ...share, isExisting: true })));
    setIsPublic(currentIsPublic);
    setPublicRole(currentPublicRole || config?.defaultViewerRoleId);
    setHasChanges(false);
  };

  return {
    ...permissions,
    allShares,
    hasChanges,
    hasAtLeastOneOwner,
    canSave,
    add,
    remove,
    setRole,
    setInsights,
    togglePublic,
    choosePublicRole,
    save,
    reset,
  };
}
