import { useEffect, useRef } from 'react';
import { useRecoilValue } from 'recoil';
import { chatShareOpenState } from '~/components/Sharing/chatShareState';
import useShareableChat from '~/hooks/Sharing/useShareableChat';
import ChatShare from '~/components/Sharing/ChatShare';
import { isTemporaryConversation } from '~/utils';
import { useLocalize } from '~/hooks';

/**
 * The header's "who sees this chat", only for a chat this person may share. A temporary chat shows no button: its panel is
 * opened from the chat's menu alone, the button stays out of sight as the place that panel is anchored to, and closing it gives
 * the focus back to that menu.
 */
/** The chat's menu: the phone's overflow menu, or the computer's. Only the one on screen takes the focus. */
const MENU_BUTTONS = ['header-menu-button', 'export-menu-button'];

export default function ChatAudience({
  isSharedButtonEnabled,
}: {
  isSharedButtonEnabled: boolean;
}) {
  const localize = useLocalize();
  const chat = useShareableChat(isSharedButtonEnabled);
  const openFor = useRecoilValue(chatShareOpenState);
  const id = chat?.conversationId;
  const temporary = chat != null && isTemporaryConversation(chat);
  const openTemporary = temporary && id != null && openFor === id;

  const wasOpen = useRef(false);
  useEffect(() => {
    if (openTemporary) {
      wasOpen.current = true;
      return undefined;
    }
    if (!wasOpen.current) {
      return undefined;
    }
    wasOpen.current = false;
    /* After the panel's own return of focus, which would go to the button nobody sees. */
    const timer = setTimeout(() => {
      for (const menu of MENU_BUTTONS) {
        const button = document.getElementById(menu);
        button?.focus();
        if (document.activeElement === button) {
          break;
        }
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [openTemporary]);

  if (id == null || (temporary && !openTemporary)) {
    return null;
  }
  return (
    <div className={temporary ? 'sr-only' : 'contents'}>
      <ChatShare key={id} conversationId={id} title={chat?.title ?? localize('com_ui_untitled')} />
    </div>
  );
}
