import { useRecoilValue } from 'recoil';
import { useParams } from 'react-router-dom';
import { Constants, PermissionTypes, Permissions } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { isTemporaryConversation } from '~/utils';
import { useHasAccess } from '~/hooks';
import store from '~/store';

/**
 * The open chat when this person may share it, else null: saved, not temporary, and allowed by both the head's role bit and the
 * installation's `sharing` capability (the bit follows the capability once the role sync has run). A route that already points
 * at another chat hides the one still in state; `new` in the route does not, because a chat's first save rewrites the address
 * without telling the router.
 */
export default function useShareableChat(isSharedButtonEnabled: boolean): TConversation | null {
  const { data: startupConfig } = useGetStartupConfig();
  const holdsCreateBit = useHasAccess({
    permissionType: PermissionTypes.SHARED_LINKS,
    permission: Permissions.CREATE,
  });
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const { conversationId: routeId } = useParams();
  const id = conversation?.conversationId;
  if (!isSharedButtonEnabled || !holdsCreateBit || startupConfig?.canShareChats === false) {
    return null;
  }
  if (id == null || id === Constants.NEW_CONVO || id === Constants.SEARCH) {
    return null;
  }
  if (routeId != null && routeId !== Constants.NEW_CONVO && routeId !== id) {
    return null;
  }
  return isTemporaryConversation(conversation) ? null : conversation;
}
