import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess } from '~/hooks';

/**
 * Whether bookmarks exist for this person: they hold the BOOKMARKS permission and the interface has not switched bookmarks off
 * (`interface.bookmarks`, which the product turns off for everyone). The tags endpoint is behind the permission, so nothing that
 * reads tags may mount without this: an ungated read is answered `403 [BOOKMARKS] Forbidden`, again on every retry and remount.
 */
export default function useBookmarksAccess(): boolean {
  const { data: startupConfig } = useGetStartupConfig();
  const hasPermission = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });
  return hasPermission === true && startupConfig?.interface?.bookmarks !== false;
}
