import { useState, useRef } from 'react';
import { Upload, Share2 } from 'lucide-react';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import { useGetSharedLinkQuery } from 'librechat-data-provider/react-query';
import type { ReactNode } from 'react';
import type * as t from '~/common';
import ExportModal from '~/components/Nav/ExportConversation/ExportModal';
import { chatShareOpenState } from '~/components/Sharing/chatShareState';
import useShareableChat from './useShareableChat';
import { useLocalize } from '~/hooks';
import store from '~/store';

export type UseExportShareResult = {
  /** New and search conversations have nothing to export or share. */
  show: boolean;
  items: t.MenuItemProps[];
  hasSharedLink: boolean;
  /** Rendered by whichever surface owns the menu. */
  dialogs: ReactNode;
};

/**
 * Export and share as menu items, so the desktop icon menu and the mobile
 * overflow menu share one set of items. Share opens the panel of the header's "who sees it" button.
 */
export default function useExportShare({
  isSharedButtonEnabled,
}: {
  isSharedButtonEnabled: boolean;
}): UseExportShareResult {
  const localize = useLocalize();
  const [showExports, setShowExports] = useState(false);
  const openShare = useSetRecoilState(chatShareOpenState);
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const shareable = useShareableChat(isSharedButtonEnabled);
  const conversation = useRecoilValue(store.conversationByIndex(0));

  const exportable =
    conversation != null &&
    conversation.conversationId != null &&
    conversation.conversationId !== 'new' &&
    conversation.conversationId !== 'search';

  /** Declared before the `exportable` gate so hook order stays stable. */
  const { data: share } = useGetSharedLinkQuery(conversation?.conversationId ?? '', {
    enabled: exportable && isSharedButtonEnabled,
  });

  const items: t.MenuItemProps[] = [
    {
      label: localize('com_ui_share'),
      onClick: () => openShare(shareable?.conversationId ?? null),
      icon: <Share2 className="text-text-secondary size-4" />,
      show: shareable != null,
      render: (props) => <button {...props} data-testid="share-conversation-menu-item" />,
    },
    {
      label: localize('com_endpoint_export'),
      onClick: () => setShowExports(true),
      icon: <Upload className="text-text-secondary size-4" />,
      /** NOTE: THE FOLLOWING PROPS ARE REQUIRED FOR MENU ITEMS THAT OPEN DIALOGS */
      hideOnClick: false,
      ref: exportButtonRef,
      render: (props) => <button {...props} />,
    },
  ];

  return {
    show: exportable,
    items,
    hasSharedLink: Boolean(share?.shareId),
    dialogs: exportable ? (
      <ExportModal
        open={showExports}
        onOpenChange={setShowExports}
        conversation={conversation}
        triggerRef={exportButtonRef}
        aria-label={localize('com_ui_export_convo_modal')}
      />
    ) : null,
  };
}
