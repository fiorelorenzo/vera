import useShareableChat from '~/hooks/Sharing/useShareableChat';
import ChatShare from '~/components/Sharing/ChatShare';
import { useLocalize } from '~/hooks';

/** The header's "who sees this chat", only for a chat this person may share. */
export default function ChatAudience({
  isSharedButtonEnabled,
}: {
  isSharedButtonEnabled: boolean;
}) {
  const localize = useLocalize();
  const chat = useShareableChat(isSharedButtonEnabled);
  if (chat?.conversationId == null) {
    return null;
  }
  return (
    <ChatShare
      key={chat.conversationId}
      conversationId={chat.conversationId}
      title={chat.title ?? localize('com_ui_untitled')}
    />
  );
}
