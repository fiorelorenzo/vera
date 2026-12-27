import React, { useState } from 'react';
import { Link, CopyCheck } from 'lucide';
import { Share2Icon, Users, UserCheck, AlertCircle } from 'lucide-react';
import { AccessRoleIds, ResourceType, SystemRoles } from 'librechat-data-provider';
import {
  Alert,
  Label,
  Button,
  OGDialog,
  MorphIcon,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogTitle,
  OGDialogDescription,
  OGDialogContent,
  OGDialogTrigger,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TPrincipal } from 'librechat-data-provider';
import {
  usePeoplePickerPermissions,
  useCopyToClipboard,
  useCanSharePublic,
  useAuthContext,
  useLocalize,
} from '~/hooks';
import UnifiedPeopleSearch from './PeoplePicker/UnifiedPeopleSearch';
import PeoplePickerAdminSettings from './PeoplePickerAdminSettings';
import PublicSharingToggle from './PublicSharingToggle';
import { SelectedPrincipalsList } from './PeoplePicker';
import { MenuContainerContext } from './container';
import { permissionErrorKey } from './errors';
import useGrantDraft from './useGrantDraft';
import { cn } from '~/utils';
import { InlineMark, Loading } from '~/components/Loading';

export default function GenericGrantAccessDialog({
  resourceName,
  resourceDbId,
  resourceId,
  resourceType,
  onGrantAccess,
  disabled = false,
  buttonClassName,
  children,
}: {
  resourceDbId?: string | null;
  resourceId?: string | null;
  resourceName?: string;
  resourceType: ResourceType;
  onGrantAccess?: (shares: TPrincipal[], isPublic: boolean, publicRole?: AccessRoleIds) => void;
  disabled?: boolean;
  buttonClassName?: string;
  children?: React.ReactNode;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const [isCopying, setIsCopying] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [menuContainer, setMenuContainer] = useState<HTMLElement | null>(null);
  const peopleSectionId = React.useId();
  const ownerErrorId = React.useId();
  const canSharePublic = useCanSharePublic(resourceType);
  const canEditAgentInsights =
    resourceType === ResourceType.AGENT && user?.role === SystemRoles.ADMIN;
  const { hasPeoplePickerAccess, peoplePickerTypeFilter } = usePeoplePickerPermissions();
  const canManagePrincipals = hasPeoplePickerAccess || canEditAgentInsights;

  /** User can use the dialog if they can manage principals or share publicly. */
  const canUseShareDialog = canManagePrincipals || canSharePublic;

  const {
    config,
    isLoadingPermissions,
    isFetchingPermissions,
    permissionsError,
    refetchPermissions,
    updatePermissionsMutation,
    currentShares,
    currentIsPublic,
    isPublic,
    publicRole,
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
  } = useGrantDraft(resourceType, resourceDbId, isModalOpen, { insights: canEditAgentInsights });

  const resourceUrl = config?.getResourceUrl ? config?.getResourceUrl(resourceId || '') : '';
  const copyResourceUrl = useCopyToClipboard({ text: resourceUrl });

  if (!resourceDbId) {
    return null;
  }

  // Don't render if user has no useful sharing permissions
  if (!canUseShareDialog) {
    return null;
  }

  if (!config) {
    console.error(`Unsupported resource type: ${resourceType}`);
    return null;
  }

  // Save all changes (unified save handler)
  const handleSave = async () => {
    try {
      if (!(await save())) {
        return;
      }

      if (onGrantAccess) {
        onGrantAccess(allShares, isPublic, publicRole);
      }

      showToast({
        message: localize('com_ui_permissions_updated_success'),
        status: 'success',
      });
    } catch (error) {
      console.error('Error updating permissions:', error);
      showToast({
        message: localize(permissionErrorKey(error)),
        status: 'error',
      });
    }
  };

  const handleModalOpenChange = (open: boolean) => {
    if (!open) {
      reset();
    }
    setIsModalOpen(open);
  };

  const totalCurrentShares = currentShares.length + (currentIsPublic ? 1 : 0);

  // On permissions load failure, keep a compact trigger-sized button so the layout holds,
  // surfacing the error (and a retry on click) through a tooltip.
  if (permissionsError) {
    return (
      <TooltipAnchor
        description={localize('com_ui_permissions_failed_load')}
        render={
          <Button
            size="sm"
            variant="outline"
            type="button"
            disabled={disabled}
            onClick={() => refetchPermissions()}
            aria-label={localize('com_ui_permissions_failed_load')}
            className={cn('h-9', buttonClassName)}
          >
            <div className="text-text-destructive flex min-w-[2rem] items-center justify-center">
              <span className="flex h-6 w-6 items-center justify-center">
                {isFetchingPermissions ? (
                  <InlineMark />
                ) : (
                  <AlertCircle className="icon-md h-4 w-4" aria-hidden="true" />
                )}
              </span>
            </div>
          </Button>
        }
      />
    );
  }

  const TriggerComponent = children ? (
    children
  ) : (
    <Button
      size="sm"
      variant="outline"
      aria-label={localize('com_ui_share_var', {
        0: config?.getShareMessage(resourceName),
      })}
      type="button"
      disabled={disabled}
      className={cn('h-9', buttonClassName)}
    >
      <div className="text-status-info flex min-w-[2rem] items-center justify-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center">
          <Share2Icon className="icon-md h-4 w-4" />
        </span>
        {totalCurrentShares > 0 && (
          <Label variant="secondary" className="cursor-pointer text-sm font-medium">
            {totalCurrentShares}
          </Label>
        )}
      </div>
    </Button>
  );

  const dialog = (
    <OGDialog open={isModalOpen} onOpenChange={handleModalOpenChange} modal>
      <OGDialogTrigger asChild>{TriggerComponent}</OGDialogTrigger>
      <OGDialogContent
        ref={setMenuContainer}
        className="flex max-h-[90dvh] w-11/12 max-w-5xl flex-col gap-0 overflow-visible p-0"
      >
        <OGDialogHeader className="shrink-0 px-5 py-5 pe-14 text-start sm:px-6">
          <div className="flex items-start gap-3">
            <div className="border-border-light bg-surface-secondary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl border">
              <Users className="size-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-1">
              <OGDialogTitle className="truncate text-xl leading-7">
                {localize('com_ui_share_var', {
                  0: config?.getShareMessage(resourceName),
                })}
              </OGDialogTitle>
              <OGDialogDescription className="sr-only">
                {localize('com_ui_share_access_description')}
              </OGDialogDescription>
            </div>
          </div>
        </OGDialogHeader>

        <div
          className="min-h-0 flex-1 overflow-y-auto px-5 py-3 sm:px-6 sm:py-4"
          aria-busy={isLoadingPermissions}
        >
          {canManagePrincipals && (
            <section aria-labelledby={peopleSectionId} className="w-full min-w-0">
              <div className="flex items-center justify-between gap-3 px-1 pb-3">
                <h3
                  id={peopleSectionId}
                  className="text-text-primary flex min-w-0 items-center gap-2 text-sm font-semibold"
                >
                  <UserCheck className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{localize('com_ui_user_group_permissions')}</span>
                </h3>
                <span className="bg-surface-tertiary text-text-secondary flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">
                  {allShares.length}
                </span>
              </div>
              <div className="w-full space-y-3">
                {isLoadingPermissions ? (
                  <Loading label={localize('com_ui_loading')} className="min-h-40 p-6" />
                ) : (
                  <>
                    <UnifiedPeopleSearch
                      onAddPeople={add}
                      label={localize('com_ui_search_people_placeholder')}
                      placeholder={localize('com_ui_search_people_placeholder')}
                      typeFilter={peoplePickerTypeFilter}
                      excludeIds={allShares.map((s) => s.idOnTheSource)}
                    />

                    {!hasAtLeastOneOwner && hasChanges && (
                      <Alert id={ownerErrorId} variant="error">
                        {localize('com_ui_at_least_one_owner_required')}
                      </Alert>
                    )}

                    {allShares.length === 0 ? (
                      <div className="border-border-medium rounded-xl border border-dashed px-5 py-8 text-center">
                        <div className="bg-surface-tertiary text-text-secondary mx-auto flex size-10 items-center justify-center rounded-full">
                          <Users className="size-5" aria-hidden="true" />
                        </div>
                        <p className="text-text-primary mt-3 text-sm font-medium">
                          {localize('com_ui_no_individual_resource_access')}
                        </p>
                        <p className="text-text-secondary mt-1 text-xs">
                          {localize('com_ui_search_above_to_add_people')}
                        </p>
                      </div>
                    ) : (
                      <SelectedPrincipalsList
                        principles={allShares}
                        onRemoveHandler={remove}
                        resourceType={resourceType}
                        onRoleChange={setRole}
                        showInsightsAccess={canEditAgentInsights}
                        onInsightsAccessChange={setInsights}
                      />
                    )}
                  </>
                )}
              </div>

              {canSharePublic && (
                <div className="border-border-light mt-4 border-t pt-4">
                  <PublicSharingToggle
                    isPublic={isPublic}
                    publicRole={publicRole}
                    onPublicToggle={togglePublic}
                    onPublicRoleChange={choosePublicRole}
                    resourceType={resourceType}
                  />
                </div>
              )}
            </section>
          )}

          {canSharePublic && !canManagePrincipals && (
            <section className="w-full">
              <PublicSharingToggle
                isPublic={isPublic}
                publicRole={publicRole}
                onPublicToggle={togglePublic}
                onPublicRoleChange={choosePublicRole}
                resourceType={resourceType}
              />
            </section>
          )}
        </div>

        <OGDialogFooter className="shrink-0 gap-3 bg-transparent px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:space-x-0 sm:px-6">
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <PeoplePickerAdminSettings />
            {resourceId && resourceUrl && (
              <TooltipAnchor
                description={
                  isCopying ? config?.getCopyUrlMessage() : localize('com_ui_copy_url_to_clipboard')
                }
                render={
                  <Button
                    variant="outline"
                    onClick={() => {
                      if (isCopying) return;
                      if (!copyResourceUrl(setIsCopying)) return;
                      showToast({
                        message: localize('com_ui_agent_url_copied'),
                        status: 'success',
                      });
                    }}
                    disabled={isCopying}
                    className={cn('shrink-0', isCopying ? 'cursor-default' : '')}
                    aria-label={localize('com_ui_copy_url_to_clipboard')}
                  >
                    <MorphIcon icon={isCopying ? CopyCheck : Link} className="size-4" />
                    {isCopying
                      ? config?.getCopyUrlMessage()
                      : localize('com_ui_copy_url_to_clipboard')}
                  </Button>
                }
              />
            )}
          </div>
          <Button
            variant="submit"
            onClick={handleSave}
            loading={updatePermissionsMutation.isLoading}
            disabled={!canSave}
            className="w-full sm:w-auto"
            aria-label={localize('com_ui_save')}
            aria-describedby={hasChanges && !hasAtLeastOneOwner ? ownerErrorId : undefined}
          >
            {updatePermissionsMutation.isLoading
              ? localize('com_ui_saving')
              : localize('com_ui_save')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );

  return (
    <MenuContainerContext.Provider value={menuContainer}>{dialog}</MenuContainerContext.Provider>
  );
}
