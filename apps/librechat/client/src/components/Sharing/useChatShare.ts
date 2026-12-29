import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useToastContext } from '@librechat/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AccessRoleIds,
  PrincipalType,
  QueryKeys,
  ResourceType,
  dataService,
} from 'librechat-data-provider';
import { useGetSharedLinkQuery } from 'librechat-data-provider/react-query';
import type { TPrincipal } from 'librechat-data-provider';
import {
  fetchConversationMessages,
  useCreateSharedLinkMutation,
  useDeleteSharedLinkMutation,
  useSharedLinkExpiryMutation,
  useGetStartupConfig,
  useUpdateSharedLinkMutation,
} from '~/data-provider';
import {
  getSharePublicationErrorCode,
  publishWithTailRetry,
} from '~/components/Conversations/ConvoOptions/SharedLinkButton';
import { useGetLatestMessage, useLatestMessageId } from '~/hooks/Messages/useLatestMessage';
import {
  NO_PEOPLE_CHANGES,
  addPeople,
  applyPeopleChanges,
  removePerson,
  changesSince,
} from './audienceDraft';
import { computeShareChanges, principalKey } from './shareChanges';
import { LIVE_AUDIENCE_QUERY, UNKNOWN_AUDIENCE, audienceOf, isExpired } from './audience';
import { useLocalize, useResourcePermissionState } from '~/hooks';
import { previewChatShare } from './chatSharePreview';
import { NotificationSeverity } from '~/common';
import { buildShareLinkUrl } from '~/utils';
import type { PeopleChanges } from './audienceDraft';
import type { Audience } from './audience';
import type { Guest } from './useGuests';
import store from '~/store';

/** What was changed and not saved; an absent choice is what the server holds. */
type Draft = { people: PeopleChanges<TPrincipal>; anyone?: boolean; files?: boolean };

const UNTOUCHED: Draft = { people: NO_PEOPLE_CHANGES };

/** The people and roles the owner has added, without the owner's own row. */
const viewersOf = (principals: TPrincipal[] | undefined): TPrincipal[] =>
  (principals ?? []).filter(
    (p) => p.accessRoleId !== AccessRoleIds.SHARED_LINK_OWNER && p.type !== PrincipalType.PUBLIC,
  );

/**
 * One of the person's own chats, shared read only with chosen people and roles of the installation
 * (`docs/administer/multi-user.md`, "Chats shared with colleagues"). Whoever it is shared with opens a copy of the chat as it was
 * when it was shared or last updated: the messages and the tool results, the attached files only if they were ticked. Nobody else
 * can open it unless "anyone with the link" was chosen where the installation and the role allow it, and stopping ends access at
 * once. A new link stops working after the installation's lifetime for links, unless its owner renews it or removes that end.
 */
export default function useChatShare(conversationId: string, open: boolean) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const queryClient = useQueryClient();
  const { data: startupConfig } = useGetStartupConfig();
  const mayBePublic = startupConfig?.sharedLinksPublic === true;

  const {
    data: share,
    isLoading: loadingLink,
    isFetching: fetchingLink,
    isError: linkFailed,
    refetch: refetchLink,
  } = useGetSharedLinkQuery(conversationId, LIVE_AUDIENCE_QUERY);
  const linkId = share?.success === true ? (share._id ?? null) : null;
  const shareId = share?.success === true ? (share.shareId ?? '') : '';
  const {
    permissionsData,
    updatePermissionsMutation,
    isLoadingPermissions,
    isFetchingPermissions,
    permissionsError,
    refetchPermissions,
  } = useResourcePermissionState(ResourceType.SHARED_LINK, linkId, LIVE_AUDIENCE_QUERY);

  /* What the panel saves is judged against what the server holds now, not what it held when the header was drawn. */
  useEffect(() => {
    if (open) {
      void refetchLink();
    }
  }, [open, refetchLink]);
  useEffect(() => {
    if (open && linkId != null) {
      void refetchPermissions();
    }
  }, [open, linkId, refetchPermissions]);

  const held = useMemo(() => viewersOf(permissionsData?.principals), [permissionsData?.principals]);
  const heldPublic = permissionsData?.public === true;
  const heldFiles = share?.success === true && share.snapshotFiles === true;

  const [draft, setDraft] = useState<Draft>(UNTOUCHED);
  const chosen = applyPeopleChanges(held, draft.people, principalKey);
  /* A person who lost the right saves the link back to private. */
  const anyone = draft.anyone ?? (heldPublic && mayBePublic);
  const files = draft.files ?? heldFiles;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setDraft(UNTOUCHED);
    setError(null);
  };

  const messages = useQuery(
    [QueryKeys.messages, conversationId, 'chat-share-preview'],
    () => fetchConversationMessages(conversationId),
    { enabled: open, staleTime: 0, refetchOnWindowFocus: false },
  );
  const preview = useMemo(() => previewChatShare(messages.data ?? []), [messages.data]);

  const activeConversationId = useRecoilValue(store.conversationIdByIndex(0));
  const activeLatestMessageId = useLatestMessageId(0);
  const getActiveLatestMessage = useGetLatestMessage(0);
  const latestMessageId = activeConversationId === conversationId ? activeLatestMessageId : null;
  /** The message the copy ends at: the tail of the branch the person is on, found again from the saved messages when the screen has none. */
  const resolveTarget = useCallback(async (): Promise<string | undefined> => {
    let selected = getActiveLatestMessage()?.messageId ?? latestMessageId;
    if (!selected) {
      await queryClient.fetchQuery(
        [QueryKeys.messages, conversationId],
        () => fetchConversationMessages(conversationId),
        { staleTime: 0 },
      );
      selected = getActiveLatestMessage()?.messageId ?? null;
    }
    if (!selected) {
      return undefined;
    }
    const found = await dataService.getMessageById(conversationId, selected);
    return found.some((m) => m.messageId === selected) ? selected : undefined;
  }, [conversationId, getActiveLatestMessage, latestMessageId, queryClient]);

  const { mutateAsync: create } = useCreateSharedLinkMutation();
  const { mutateAsync: update } = useUpdateSharedLinkMutation();
  const remove = useDeleteSharedLinkMutation();
  const expiry = useSharedLinkExpiryMutation();

  const changes = computeShareChanges(held, chosen);
  const peopleChanged = changes.updated.length > 0 || changes.removed.length > 0;
  const filesChanged = share?.success === true && heldFiles !== files;
  const publicChanged = anyone !== heldPublic;

  const fail = (failure: unknown) => {
    console.error('Failed to share the chat:', failure);
    const message = localize(
      getSharePublicationErrorCode(failure) === 'NO_MESSAGES'
        ? 'com_ui_share_no_messages'
        : 'com_chat_share_error',
    );
    setError(message);
    showToast({ message, severity: NotificationSeverity.ERROR, showIcon: true });
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const updateCopy = (snapshotFiles: boolean) =>
    publishWithTailRetry(resolveTarget, (target) =>
      update({ shareId, targetMessageId: target, snapshotFiles }),
    );

  /** Makes the link when there is none, then writes who may open it. One press. */
  const save = () =>
    run(async () => {
      const sent = draft;
      /* A link anyone can open has an end: one whose end was removed gets a new one before it is opened to all. */
      if (anyone && linkId != null && share?.expiredAt == null) {
        await expiry.mutateAsync({ shareId, expires: true });
      }
      let id = linkId;
      if (id == null) {
        const made = await publishWithTailRetry(resolveTarget, (target) =>
          create({ conversationId, targetMessageId: target, snapshotFiles: files }),
        );
        id = made._id ?? null;
      }
      if (id == null) {
        throw new Error('the link has no id');
      }
      const resourceId = id;
      const { updated, removed } = computeShareChanges(linkId == null ? [] : held, chosen);
      const grants = updated.map((p) => ({ ...p, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER }));
      const write = (data: { updated: TPrincipal[]; removed: TPrincipal[]; public?: boolean }) =>
        updatePermissionsMutation.mutateAsync({
          resourceType: ResourceType.SHARED_LINK,
          resourceId,
          data: {
            ...data,
            ...(data.public ? { publicAccessRoleId: AccessRoleIds.SHARED_LINK_VIEWER } : {}),
          },
        });
      const closesLink = heldPublic && !anyone;
      const opensLink = anyone && !heldPublic;
      const closing = removed.length > 0 || closesLink;
      const opening = grants.length > 0 || opensLink;
      /* A link just made says whether anyone has it; on one that exists only a change is sent, so that a link closed
         elsewhere is never opened again by an answer read before. */
      const everyone = linkId == null || closesLink || opensLink ? { public: anyone } : {};
      if (linkId != null && filesChanged) {
        /* Closing first, the copy next, opening last: a failure part way never leaves it more open than chosen. */
        if (closing) {
          await write({ updated: [], removed, ...(closesLink ? { public: false } : {}) });
        }
        await updateCopy(files);
        if (opening) {
          await write({ updated: grants, removed: [], ...(opensLink ? { public: true } : {}) });
        }
      } else if (closing || opening) {
        await write({ updated: grants, removed, ...everyone });
      }
      await queryClient.invalidateQueries([QueryKeys.sharedLinks]);
      /* The server's own answer is read before the choices are dropped, so the list never empties in between. A read
         already under way is dropped first: it may have left before the last write. */
      const grantsKey = [QueryKeys.resourcePermissions, ResourceType.SHARED_LINK, resourceId];
      await queryClient.cancelQueries(grantsKey);
      await queryClient.prefetchQuery(grantsKey, () =>
        dataService.getResourcePermissions(ResourceType.SHARED_LINK, resourceId),
      );
      setDraft((now) => changesSince(now, sent));
    });

  /** Replaces the copy with the chat as it is now; who may open it and whether its files are in do not change. */
  const refresh = () =>
    run(async () => {
      await updateCopy(heldFiles);
      showToast({
        message: localize('com_chat_share_updated'),
        severity: NotificationSeverity.SUCCESS,
      });
    });

  const stop = () =>
    run(async () => {
      await remove.mutateAsync({ shareId });
      setDraft(UNTOUCHED);
    });

  const add = (picked: TPrincipal[]) =>
    setDraft((now) => ({
      ...now,
      people: addPeople(
        now.people,
        held,
        picked.map((p) => ({ ...p, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER })),
        principalKey,
      ),
    }));

  /** A guest named in the panel is shared with like any other person: read only, and saved with the rest. */
  const addGuest = (guest: Guest) =>
    add([
      {
        type: PrincipalType.USER,
        id: guest.id,
        idOnTheSource: guest.id,
        name: guest.name,
        email: guest.email,
        source: 'local',
      } as TPrincipal,
    ]);

  const linked = share?.success === true;
  const expired = linked && isExpired(share.expiredAt);
  let audience: Audience = audienceOf({
    people: linked && !expired ? held : [],
    link: linked && !expired && heldPublic,
  });
  /* The link is known and who has it was never read: the panel still opens, to copy the link or to stop sharing. */
  const grantsUnknown = linkId != null && permissionsData == null && permissionsError != null;
  if (share == null && linkFailed) {
    audience = { kind: 'failed', retry: () => void refetchLink() };
  } else if (grantsUnknown) {
    audience = { kind: 'failed' };
  } else if (share == null || loadingLink || (linkId != null && isLoadingPermissions)) {
    audience = UNKNOWN_AUDIENCE;
  }
  /* What is on screen stays when it cannot be read again; only saving against it waits. */
  const readFailed = share != null && (linkFailed || (linkId != null && permissionsError != null));
  const retryRead = () => {
    void refetchLink();
    if (linkId != null) {
      void refetchPermissions();
    }
  };

  return {
    audience,
    share,
    linked,
    expired,
    shared: linked && (held.length > 0 || heldPublic),
    copyUrl: linked ? buildShareLinkUrl(shareId) : null,
    held,
    chosen,
    anyone,
    heldPublic,
    files,
    preview,
    previewLoading: messages.isLoading,
    busy,
    error,
    grantsUnknown,
    retryRead: readFailed ? retryRead : undefined,
    /* A link nobody else has and the list left empty are two things: taking the last person off is a change to save. */
    canSave:
      audience.kind !== 'unknown' &&
      !readFailed &&
      !fetchingLink &&
      !isFetchingPermissions &&
      (linked ? peopleChanged || filesChanged || publicChanged : chosen.length > 0 || anyone),
    add,
    addGuest,
    removePerson: (key: string) =>
      setDraft((now) => ({ ...now, people: removePerson(now.people, held, key, principalKey) })),
    setAnyone: (value: boolean) => setDraft((now) => ({ ...now, anyone: value })),
    setFiles: (value: boolean) => setDraft((now) => ({ ...now, files: value })),
    reset,
    save,
    refresh,
    stop,
    expiryBusy: expiry.isLoading,
    setExpiry: (expires: boolean) => expiry.mutate({ shareId, expires }, { onError: fail }),
  };
}
