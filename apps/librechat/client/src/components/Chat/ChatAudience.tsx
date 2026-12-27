import { useRecoilValue } from 'recoil';
import { chatShareOpenState } from '~/components/Sharing/chatShareState';
import useShareableChat from '~/hooks/Sharing/useShareableChat';
import ChatShare from '~/components/Sharing/ChatShare';
import { isTemporaryConversation } from '~/utils';
import { useLocalize } from '~/hooks';

/**
 * The header's "who sees this chat", only for a chat this person may share. A temporary chat shows no button: its panel is
 * opened from the chat's menu alone, and the button stays out of sight as the place that panel is anchored to.
 */
export default function ChatAudience({
  isSharedButtonEnabled,
}: {
  isSharedButtonEnabled: boolean;
}) {
  const localize = useLocalize();
  const chat = useShareableChat(isSharedButtonEnabled);
  const openFor = useRecoilValue(chatShareOpenState);
  if (chat?.conversationId == null) {
    return null;
  }
  const temporary = isTemporaryConversation(chat);
  if (temporary && openFor !== chat.conversationId) {
    return null;
  }
  return (
    <div className={temporary ? 'sr-only' : 'contents'}>
      <ChatShare
        key={chat.conversationId}
        conversationId={chat.conversationId}
        title={chat.title ?? localize('com_ui_untitled')}
      />
    </div>
  );
}
