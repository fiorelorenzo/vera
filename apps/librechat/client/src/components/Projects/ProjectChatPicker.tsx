/** TENANT-ONLY. Moves a chat the person already has into the project: the same move as a chat's own menu. */
import { useMemo } from 'react';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  useToastContext,
} from '@librechat/client';
import {
  useAssignConversationToProjectMutation,
  useConversationsInfiniteQuery,
} from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';

export default function ProjectChatPicker({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const assign = useAssignConversationToProjectMutation();
  const { data, isLoading, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useConversationsInfiniteQuery({ sortBy: 'updatedAt', sortDirection: 'desc' });
  const chats = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((page) => page.conversations)
        .filter((chat) => !chat.chatProjectId),
    [data?.pages],
  );

  const move = (conversationId: string) =>
    assign.mutate(
      { conversationId, projectId },
      {
        onSuccess: onClose,
        onError: () =>
          showToast({
            message: localize('com_ui_project_first_chat_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          }),
      },
    );

  let body = <Loading label={localize('com_ui_loading')} />;
  if (!isLoading) {
    body = (
      <>
        {chats.length === 0 && !hasNextPage ? (
          <p className="text-text-secondary text-sm">{localize('com_ui_project_first_no_chats')}</p>
        ) : null}
        <ul className="flex flex-col">
          {chats.map((chat) => (
            <li key={chat.conversationId}>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 w-full justify-start"
                disabled={assign.isLoading}
                onClick={() => move(chat.conversationId ?? '')}
              >
                <span className="truncate">{chat.title || localize('com_ui_new_chat')}</span>
              </Button>
            </li>
          ))}
        </ul>
        {hasNextPage ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {localize('com_ui_load_more')}
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <OGDialog open onOpenChange={(open) => !open && onClose()}>
      <OGDialogContent
        className="flex max-h-[80dvh] w-11/12 max-w-md flex-col gap-3"
        aria-describedby={undefined}
      >
        <OGDialogTitle>{localize('com_ui_project_first_pick_chat')}</OGDialogTitle>
        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">{body}</div>
      </OGDialogContent>
    </OGDialog>
  );
}
