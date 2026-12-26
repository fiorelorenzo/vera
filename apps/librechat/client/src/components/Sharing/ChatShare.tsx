import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Eye, Users, X } from 'lucide-react';
import {
  AccessRoleIds,
  PrincipalType,
  QueryKeys,
  ResourceType,
  dataService,
} from 'librechat-data-provider';
import { useGetSharedLinkQuery } from 'librechat-data-provider/react-query';
import {
  Button,
  Label,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
  Switch,
  useToastContext,
} from '@librechat/client';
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
import { useAuthContext, useLocalize, useResourcePermissionState } from '~/hooks';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';
import { computeShareChanges, dedupeNewShares, principalKey } from './shareChanges';
import { UnifiedPeopleSearch } from './PeoplePicker';
import LinkExpiry from './LinkExpiry';
import GuestInvite from './GuestInvite';
import { useGuests } from './useGuests';
import type { Guest } from './useGuests';
import PrincipalAvatar from './PrincipalAvatar';
import { principalLabel } from './roleLabel';
import { previewChatShare } from './chatSharePreview';
import type { ChatSharePreview } from './chatSharePreview';
import { NotificationSeverity } from '~/common';
import { buildShareLinkUrl } from '~/utils';
import store from '~/store';

const COPIED_MS = 2000;
const PEOPLE = [PrincipalType.USER, PrincipalType.ROLE] as Array<
  PrincipalType.USER | PrincipalType.ROLE
>;

/** The people and roles the owner has added, without the owner's own row. */
const viewersOf = (principals: TPrincipal[] | undefined): TPrincipal[] =>
  (principals ?? []).filter(
    (p) => p.accessRoleId !== AccessRoleIds.SHARED_LINK_OWNER && p.type !== PrincipalType.PUBLIC,
  );

function Row({
  principal,
  disabled,
  guestUntil,
  onRemove,
}: {
  principal: TPrincipal;
  disabled: boolean;
  /** The day a guest from outside ends, when this person is one. */
  guestUntil?: string;
  onRemove: () => void;
}) {
  const lang = useLang();
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const name =
    principalLabel(principal, {
      adminRole: startupConfig?.sharedLinksAdminRoleName,
      everyoneElse: localize('com_chat_share_role_default'),
    }) || localize('com_ui_unknown');
  const isRole = principal.type === PrincipalType.ROLE;
  let detail = isRole ? localize('com_chat_share_role_detail') : principal.email;
  if (guestUntil != null) {
    detail = [
      principal.email,
      localize('com_guest_invite_badge', { date: formatDay(guestUntil, lang) }),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return (
    <li
      className="border-border-light flex min-h-11 items-center gap-3 border-b last:border-b-0"
      data-testid={`chat-share-person-${principalKey(principal)}`}
    >
      <PrincipalAvatar principal={principal} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate text-sm font-medium">{name}</span>
        {detail ? (
          <span className="text-text-secondary block truncate text-xs">{detail}</span>
        ) : null}
      </span>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={localize('com_chat_share_remove', { name })}
        title={localize('com_chat_share_remove', { name })}
        disabled={disabled}
        onClick={onRemove}
        className="size-9 shrink-0"
      >
        <X className="size-4" aria-hidden="true" />
      </Button>
    </li>
  );
}

/** The counts and excerpts under "What they will see". */
function PreviewBody({
  preview,
  loading,
  filesIncluded,
}: {
  preview: ChatSharePreview;
  loading: boolean;
  filesIncluded: boolean;
}) {
  const localize = useLocalize();
  if (loading) {
    return <Spinner className="size-4" />;
  }
  if (preview.messages === 0) {
    return (
      <p className="text-text-secondary text-xs">{localize('com_chat_share_preview_empty')}</p>
    );
  }
  return (
    <>
      <ul className="text-text-secondary flex flex-col gap-0.5 text-xs">
        <li>{localize('com_chat_share_preview_messages', { count: preview.messages })}</li>
        {preview.toolResults > 0 ? (
          <li>
            {localize('com_chat_share_preview_tools', {
              count: preview.toolResults,
              names: preview.tools.join(', '),
            })}
          </li>
        ) : null}
        {preview.code ? (
          <li data-testid="chat-share-preview-code">{localize('com_chat_share_preview_code')}</li>
        ) : null}
        {preview.files > 0 ? (
          <li data-testid="chat-share-preview-files">
            {localize(
              filesIncluded
                ? 'com_chat_share_preview_files_in'
                : 'com_chat_share_preview_files_out',
              { count: preview.files },
            )}
          </li>
        ) : null}
      </ul>
      <ol className="mt-1 flex flex-col gap-1" data-testid="chat-share-preview-lines">
        {preview.lines.map((line, index) => (
          <li key={`${index}-${line.text}`} className="text-text-secondary text-xs">
            <span className="text-text-primary font-medium">
              {localize(line.mine ? 'com_chat_share_preview_you' : 'com_chat_share_preview_answer')}
              {': '}
            </span>
            {line.text}
          </li>
        ))}
      </ol>
    </>
  );
}

/**
 * Shares one of the person's own chats, read only, with chosen people and roles of the installation (`docs/administer/multi-user.md`, "Chats shared
 * with colleagues"). What a person it is shared with opens is a copy of the chat as it was when it was shared or last updated: the messages
 * and the tool results, the attached files only if they were ticked. Nobody else can open it unless they chose "anyone with the link" where the installation and their role allow it, and stopping the sharing ends access at once;
 * a new link stops working after the installation's lifetime for links, unless its owner renews it or removes that end. The words follow the artifacts' General access dialog.
 */
export default function ChatShare({
  conversationId,
  title,
  open,
  onOpenChange,
  triggerRef,
}: {
  conversationId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const queryClient = useQueryClient();
  const { data: startupConfig } = useGetStartupConfig();
  const canShareFiles = startupConfig?.sharedLinksSnapshotFilesEnabled === true;
  const expiryDays = startupConfig?.sharedLinksExpiryDays;
  /** The person's own guests (only asked where they may invite one): what marks a name in the list as a guest, with its day. */
  const guestList = useGuests(open && startupConfig?.guestInvites != null);
  const guestUntil = new Map(
    (guestList.data?.guests ?? []).map((guest) => [guest.id, guest.expiresAt]),
  );

  const { data: share, isLoading: loadingLink } = useGetSharedLinkQuery(conversationId, {
    enabled: open,
  });
  const linkId = share?.success === true ? (share._id ?? null) : null;
  const shareId = share?.success === true ? (share.shareId ?? '') : '';
  const { permissionsData, updatePermissionsMutation, isLoadingPermissions } =
    useResourcePermissionState(ResourceType.SHARED_LINK, linkId, open);

  const [chosen, setChosen] = useState<TPrincipal[]>([]);
  const [files, setFiles] = useState(false);
  /** Whether the person wants anyone with the link to read it; only offered where they may (`sharedLinksPublic`). */
  const [anyone, setAnyone] = useState(false);
  const mayBePublic = startupConfig?.sharedLinksPublic === true;
  const heldPublic = permissionsData?.public === true;
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const held = useMemo(() => viewersOf(permissionsData?.principals), [permissionsData?.principals]);
  useEffect(() => {
    /* Not while a save runs: the link made halfway would otherwise empty the list before it is written. */
    if (open && !busy) {
      setChosen(held.map((p) => ({ ...p })));
      /* A person who lost the right saves the link back to private. */
      setAnyone(heldPublic && mayBePublic);
    }
  }, [held, heldPublic, mayBePublic, open, busy]);
  useEffect(() => {
    if (open) {
      setFiles(share?.success === true && share.snapshotFiles === true);
      setFailed(false);
    }
  }, [open, share?.success, share?.snapshotFiles]);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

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
    const saved = await dataService.getMessageById(conversationId, selected);
    return saved.some((m) => m.messageId === selected) ? selected : undefined;
  }, [conversationId, getActiveLatestMessage, latestMessageId, queryClient]);

  const { mutateAsync: create } = useCreateSharedLinkMutation();
  const { mutateAsync: update } = useUpdateSharedLinkMutation();
  const remove = useDeleteSharedLinkMutation();
  const expiry = useSharedLinkExpiryMutation();

  const changes = computeShareChanges(held, chosen);
  const peopleChanged = changes.updated.length > 0 || changes.removed.length > 0;
  const filesChanged = share?.success === true && (share.snapshotFiles === true) !== files;
  const publicChanged = anyone !== heldPublic;

  const fail = (error: unknown) => {
    console.error('Failed to share the chat:', error);
    const code = getSharePublicationErrorCode(error);
    setFailed(true);
    showToast({
      message:
        code === 'NO_MESSAGES'
          ? localize('com_ui_share_no_messages')
          : localize('com_chat_share_error'),
      severity: NotificationSeverity.ERROR,
      showIcon: true,
    });
  };

  /** Makes the link when there is none, then writes who may open it. One press, so nothing is half shared. */
  const save = async () => {
    setBusy(true);
    setFailed(false);
    try {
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
      } else if (filesChanged) {
        await publishWithTailRetry(resolveTarget, (target) =>
          update({ shareId, targetMessageId: target, snapshotFiles: files }),
        );
      }
      if (id == null) {
        throw new Error('the link has no id');
      }
      const { updated, removed } = computeShareChanges(linkId == null ? [] : held, chosen);
      if (updated.length > 0 || removed.length > 0 || publicChanged) {
        await updatePermissionsMutation.mutateAsync({
          resourceType: ResourceType.SHARED_LINK,
          resourceId: id,
          data: {
            updated: updated.map((p) => ({ ...p, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER })),
            removed,
            public: anyone,
            ...(anyone ? { publicAccessRoleId: AccessRoleIds.SHARED_LINK_VIEWER } : {}),
          },
        });
      }
      await queryClient.invalidateQueries([QueryKeys.sharedLinks]);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  /** Replaces the copy with the chat as it is now; who may open it does not change. */
  const refresh = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await publishWithTailRetry(resolveTarget, (target) =>
        update({ shareId, targetMessageId: target, snapshotFiles: files }),
      );
      showToast({
        message: localize('com_chat_share_updated'),
        severity: NotificationSeverity.SUCCESS,
      });
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await remove.mutateAsync({ shareId });
      setChosen([]);
      setAnyone(false);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    navigator.clipboard
      .writeText(buildShareLinkUrl(shareId))
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };

  const add = (picked: TPrincipal[]) =>
    setChosen((now) =>
      dedupeNewShares(now, picked).length === 0
        ? now
        : [
            ...now,
            ...dedupeNewShares(now, picked).map((p) => ({
              ...p,
              accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
            })),
          ],
    );

  /** A guest named in the dialog is shared with like any other person: read only, and saved with the rest by Share. */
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

  const loading = loadingLink || (linkId != null && isLoadingPermissions);
  const shared = share?.success === true && (held.length > 0 || heldPublic);
  const summary = (() => {
    if (loading) {
      return '\u00a0';
    }
    if (!shared) {
      return localize('com_chat_share_state_private');
    }
    if (heldPublic) {
      return localize('com_chat_share_state_public');
    }
    return localize(held.length === 1 ? 'com_chat_share_state_one' : 'com_chat_share_state_other', {
      count: held.length,
    });
  })();
  const canSave =
    (chosen.length > 0 || anyone || publicChanged) &&
    (share?.success !== true || peopleChanged || filesChanged || publicChanged);

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        title={localize('com_chat_share_title', { title })}
        className="flex max-h-[90vh] w-11/12 max-w-lg flex-col gap-3 overflow-y-auto"
        data-testid="chat-share-dialog"
      >
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_chat_share_title', { title })}</OGDialogTitle>
        </OGDialogHeader>
        <p className="text-text-secondary text-sm">{localize('com_chat_share_intro')}</p>
        <p
          role="status"
          data-testid="chat-share-summary"
          className="text-text-primary flex min-h-5 items-center gap-1.5 text-sm font-medium"
        >
          {shared ? (
            <Check className="text-status-success size-4 shrink-0" aria-hidden="true" />
          ) : null}
          {summary}
        </p>

        <UnifiedPeopleSearch
          onAddPeople={add}
          typeFilter={PEOPLE}
          excludeIds={[user?.id, ...chosen.map((p) => p.idOnTheSource ?? p.id)]}
          placeholder={localize('com_chat_share_search')}
          label={localize('com_chat_share_search')}
        />

        <div>
          <h3 className="text-text-primary text-sm font-semibold">
            {localize('com_chat_share_people')}
          </h3>
          <ul data-testid="chat-share-people" className="mt-1 flex flex-col">
            <li
              data-testid="chat-share-owner"
              className="border-border-light text-text-primary flex min-h-11 items-center gap-3 border-b text-sm font-medium last:border-b-0"
            >
              <Users className="text-text-secondary size-4" aria-hidden="true" />
              {localize('com_chat_share_owner')}
            </li>
            {chosen.map((principal) => (
              <Row
                key={principalKey(principal)}
                principal={principal}
                guestUntil={guestUntil.get(String(principal.id ?? principal.idOnTheSource))}
                disabled={busy}
                onRemove={() =>
                  setChosen((now) => now.filter((p) => principalKey(p) !== principalKey(principal)))
                }
              />
            ))}
          </ul>
        </div>

        <GuestInvite
          kind="chats"
          chosenIds={chosen.map((p) => String(p.id ?? p.idOnTheSource))}
          disabled={busy}
          onPick={addGuest}
        />

        <div className="border-border-light flex flex-col gap-1 border-t pt-3">
          <h3 className="text-text-primary text-sm font-semibold">
            {localize('com_chat_share_access')}
          </h3>
          {mayBePublic || heldPublic ? (
            <div role="radiogroup" aria-label={localize('com_chat_share_access')}>
              {[false, true].map((value) => (
                <label
                  key={String(value)}
                  className="text-text-primary flex min-h-11 cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    type="radio"
                    name="chat-share-access"
                    className="accent-surface-submit size-4 dark:scheme-dark"
                    checked={anyone === value}
                    disabled={busy || (value && !mayBePublic)}
                    onChange={() => setAnyone(value)}
                  />
                  {localize(
                    value ? 'com_chat_share_access_public' : 'com_chat_share_access_people',
                  )}
                </label>
              ))}
            </div>
          ) : (
            <p className="text-text-primary text-sm">{localize('com_chat_share_access_people')}</p>
          )}
          <p data-testid="chat-share-access-help" className="text-text-secondary text-xs">
            {localize(
              anyone ? 'com_chat_share_access_public_help' : 'com_chat_share_access_people_help',
            )}
          </p>
          {anyone && startupConfig?.sharedLinksInternalAddress === true ? (
            <p data-testid="chat-share-internal" className="text-status-warning text-xs">
              {localize('com_chat_share_access_internal')}
            </p>
          ) : null}
        </div>

        <section
          data-testid="chat-share-preview"
          aria-labelledby="chat-share-preview-title"
          className="border-border-light flex flex-col gap-1.5 rounded-lg border p-3"
        >
          <h3
            id="chat-share-preview-title"
            className="text-text-primary flex items-center gap-1.5 text-sm font-semibold"
          >
            <Eye className="size-4" aria-hidden="true" />
            {localize('com_chat_share_preview')}
          </h3>
          <PreviewBody preview={preview} loading={messages.isLoading} filesIncluded={files} />
        </section>

        {canShareFiles ? (
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Label
                id="chat-share-files-label"
                htmlFor="chat-share-files"
                className="text-sm font-medium"
              >
                {localize('com_chat_share_files')}
              </Label>
              <p className="text-text-secondary text-xs">{localize('com_chat_share_files_help')}</p>
            </div>
            <Switch
              id="chat-share-files"
              aria-labelledby="chat-share-files-label"
              checked={files}
              onCheckedChange={setFiles}
              disabled={busy}
              data-testid="chat-share-files"
            />
          </div>
        ) : null}

        {share?.success === true && expiryDays != null ? (
          <LinkExpiry
            testId="chat-share-expiry"
            until={share.expiredAt}
            days={expiryDays}
            busy={busy || expiry.isLoading}
            removable={!heldPublic && !anyone}
            onChange={(expires) => expiry.mutate({ shareId, expires }, { onError: fail })}
          />
        ) : (
          <p data-testid="chat-share-expiry" className="text-text-secondary text-xs">
            {expiryDays != null
              ? localize('com_chat_share_expires_in', { days: expiryDays })
              : null}
          </p>
        )}

        {failed ? (
          <p role="alert" data-testid="chat-share-error" className="text-status-error text-sm">
            {localize('com_chat_share_error')}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {share?.success === true ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={copy}
                  data-testid="chat-share-copy"
                >
                  {copied ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    <Copy className="size-4" aria-hidden="true" />
                  )}
                  <span>{localize(copied ? 'com_chat_share_copied' : 'com_chat_share_copy')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={busy}
                  onClick={refresh}
                  data-testid="chat-share-refresh"
                >
                  {localize('com_chat_share_refresh')}
                </Button>
                <Button
                  type="button"
                  variant="destructive-soft"
                  className="min-h-11"
                  disabled={busy}
                  onClick={stop}
                  data-testid="chat-share-stop"
                >
                  {localize('com_chat_share_stop')}
                </Button>
              </>
            ) : null}
          </div>
          <div className="ms-auto flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              data-testid="chat-share-done"
            >
              {localize('com_chat_share_done')}
            </Button>
            <Button
              type="button"
              variant="submit"
              className="min-h-11"
              disabled={busy || loading || !canSave}
              onClick={save}
              data-testid="chat-share-save"
            >
              {busy ? <Spinner className="size-4" /> : null}
              {localize(share?.success === true ? 'com_chat_share_save' : 'com_chat_share_share')}
            </Button>
          </div>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
