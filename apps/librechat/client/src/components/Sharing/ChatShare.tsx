import { useEffect } from 'react';
import { useRecoilState } from 'recoil';
import { Button, Label, Switch } from '@librechat/client';
import { AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import { OwnerRow, PersonRow, RemoveButton } from './AudiencePeople';
import TeamAudience, { isTeam, takenTeams, useTakeBackConfirm } from './TeamAudience';
import { useAuthContext, useLocalize } from '~/hooks';
import { ChatExcerpts, ChatSees } from './ChatPreview';
import { useGetStartupConfig } from '~/data-provider';
import { chatShareOpenState } from './chatShareState';
import { principalKey } from './shareChanges';
import usePrincipalName from './usePrincipalName';
import { UnifiedPeopleSearch } from './PeoplePicker';
import AudienceFooter from './AudienceFooter';
import AudiencePanel from './AudiencePanel';
import AudienceFold from './AudienceFold';
import AccessChoice from './AccessChoice';
import { isShared } from './audience';
import useChatShare from './useChatShare';
import GuestInvite from './GuestInvite';
import useLang from '~/hooks/useLang';
import { useGuests } from './useGuests';
import { formatDay } from '~/utils/format';
import LinkExpiry from './LinkExpiry';

/** A chat is only ever read. */
const TEAM_LEVELS = [
  { id: AccessRoleIds.SHARED_LINK_VIEWER, label: 'com_audience_level_read' as const },
];

const PEOPLE = [PrincipalType.USER, PrincipalType.ROLE] as Array<
  PrincipalType.USER | PrincipalType.ROLE
>;

/** Who sees one of the person's own chats, and the panel that changes it. */
export default function ChatShare({
  conversationId,
  title,
}: {
  conversationId: string;
  title: string;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const { user } = useAuthContext();
  const principalName = usePrincipalName();
  const [openFor, setOpenFor] = useRecoilState(chatShareOpenState);
  const open = openFor === conversationId;
  const { data: startupConfig } = useGetStartupConfig();
  const canShareFiles = startupConfig?.sharedLinksSnapshotFilesEnabled === true;
  const expiryDays = startupConfig?.sharedLinksExpiryDays;
  const mayBePublic = startupConfig?.sharedLinksPublic === true;
  /** The person's own guests (only asked where they may invite one): what marks a name in the list as a guest, with its day. */
  const guestList = useGuests(open && startupConfig?.guestInvites != null);
  const guestUntil = new Map(
    (guestList.data?.guests ?? []).map((guest) => [guest.id, guest.expiresAt]),
  );
  const chat = useChatShare(conversationId, open);
  const { busy, chosen, anyone } = chat;
  const takeBack = useTakeBackConfirm({
    taken: takenTeams(chat.held, chosen),
    draft: JSON.stringify([
      chosen.map((principal) => [principal.type, principal.id, principal.accessRoleId]),
      anyone,
      chat.files,
    ]),
    save: () => void chat.save(),
    chat: true,
    testId: 'chat-share',
  });

  useEffect(() => () => setOpenFor(null), [setOpenFor]);

  const toggle = (next: boolean) => {
    if (!next) {
      /* A save under way is seen through: what it answers belongs on screen. */
      if (busy) {
        return;
      }
      chat.reset();
      takeBack.cancel();
    }
    setOpenFor(next ? conversationId : null);
  };

  const detailOf = (principal: TPrincipal) => {
    if (principal.type === PrincipalType.ROLE) {
      return localize('com_chat_share_role_detail');
    }
    const until = guestUntil.get(String(principal.id ?? principal.idOnTheSource));
    if (until == null) {
      return principal.email;
    }
    return [principal.email, localize('com_guest_invite_badge', { date: formatDay(until, lang) })]
      .filter(Boolean)
      .join(' · ');
  };

  const expiry =
    chat.share?.success === true && expiryDays != null ? (
      <LinkExpiry
        testId="chat-share-expiry"
        until={chat.share.expiredAt}
        days={expiryDays}
        busy={busy || chat.expiryBusy}
        removable={!chat.heldPublic && !anyone}
        onChange={chat.setExpiry}
      />
    ) : (
      expiryDays != null && (
        <p data-testid="chat-share-expiry" className="text-text-secondary text-xs">
          {localize('com_chat_share_expires_in', { days: expiryDays })}
        </p>
      )
    );

  const stopButton = (
    <Button
      type="button"
      variant="destructive-soft"
      className="min-h-11"
      disabled={busy}
      onClick={chat.stop}
      data-testid="chat-share-stop"
    >
      {localize('com_chat_share_stop')}
    </Button>
  );

  return (
    <AudiencePanel
      audience={chat.audience}
      name={title}
      open={open}
      onOpenChange={toggle}
      testId="chat-share"
      compact
      onRetryRead={chat.retryRead}
      footer={
        takeBack.confirm ?? (
          <AudienceFooter
            testId="chat-share"
            copyUrl={chat.copyUrl}
            shared={chat.shared}
            disabled={!chat.canSave}
            busy={busy}
            error={chat.error}
            onSubmit={takeBack.press}
            focus={takeBack.returnTo}
          />
        )
      }
    >
      {chat.grantsUnknown ? (
        <div>{stopButton}</div>
      ) : (
        <>
          <ul
            data-testid="chat-share-people"
            aria-label={localize('com_chat_share_people')}
            className="flex flex-col"
          >
            <OwnerRow testId="chat-share-owner" />
            {chosen
              .filter((principal) => !isTeam(principal))
              .map((principal) => {
                const key = principalKey(principal);
                const name = principalName(principal);
                return (
                  <PersonRow
                    key={key}
                    principal={principal}
                    name={name}
                    detail={detailOf(principal)}
                    testId={`chat-share-person-${key}`}
                  >
                    <RemoveButton
                      name={name}
                      disabled={busy}
                      onRemove={() => chat.removePerson(key)}
                    />
                  </PersonRow>
                );
              })}
          </ul>

          <TeamAudience
            held={chat.held}
            chosen={chosen}
            levels={TEAM_LEVELS}
            disabled={busy}
            everyone={anyone}
            chat
            onSet={(team, role) =>
              role == null ? chat.removePerson(principalKey(team)) : chat.add([team])
            }
            testId="chat-share"
          />

          <UnifiedPeopleSearch
            onAddPeople={chat.add}
            typeFilter={PEOPLE}
            excludeIds={[user?.id, ...chosen.map((p) => p.idOnTheSource ?? p.id)]}
            placeholder={localize('com_chat_share_search')}
            label={localize('com_chat_share_search')}
          />

          {mayBePublic || chat.heldPublic ? (
            <AccessChoice
              label={localize('com_chat_share_access')}
              value={anyone ? 'public' : 'people'}
              options={[
                { value: 'people', label: localize('com_chat_share_access_people') },
                {
                  value: 'public',
                  label: localize('com_chat_share_access_public'),
                  disabled: !mayBePublic,
                },
              ]}
              disabled={busy}
              onChange={(next) => chat.setAnyone(next === 'public')}
              testId="chat-share-access"
            />
          ) : null}
          {anyone ? (
            <p data-testid="chat-share-access-help" className="text-text-secondary text-xs">
              {localize('com_chat_share_access_public_help')}
            </p>
          ) : null}
          {anyone && startupConfig?.sharedLinksInternalAddress === true ? (
            <p data-testid="chat-share-internal" className="text-status-warning text-xs">
              {localize('com_chat_share_access_internal')}
            </p>
          ) : null}

          {/* What "they" will read, not said while the last of them is being taken away. */}
          {anyone || chosen.length > 0 || !isShared(chat.audience) ? (
            <>
              <p data-testid="chat-share-sees" className="text-text-secondary text-xs">
                <ChatSees
                  preview={chat.preview}
                  loading={chat.previewLoading}
                  filesIncluded={chat.files}
                />
              </p>
              {chat.preview.code ? (
                <p data-testid="chat-share-preview-code" className="text-text-secondary text-xs">
                  {localize('com_chat_share_preview_code')}
                </p>
              ) : null}
            </>
          ) : null}

          {chat.expired ? expiry : null}

          <AudienceFold>
            <ChatExcerpts preview={chat.preview} />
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
                  <p className="text-text-secondary text-xs">
                    {localize('com_chat_share_files_help')}
                  </p>
                </div>
                <Switch
                  id="chat-share-files"
                  aria-labelledby="chat-share-files-label"
                  checked={chat.files}
                  onCheckedChange={chat.setFiles}
                  disabled={busy}
                  data-testid="chat-share-files"
                />
              </div>
            ) : null}
            <GuestInvite
              kind="chats"
              chosenIds={chosen.map((p) => String(p.id ?? p.idOnTheSource))}
              disabled={busy}
              onPick={chat.addGuest}
            />
            {chat.expired ? null : expiry}
            {chat.linked ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={busy}
                  onClick={chat.refresh}
                  data-testid="chat-share-refresh"
                >
                  {localize('com_chat_share_refresh')}
                </Button>
                {stopButton}
              </div>
            ) : null}
          </AudienceFold>
        </>
      )}
    </AudiencePanel>
  );
}
