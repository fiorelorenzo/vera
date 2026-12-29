import { memo, useCallback, useId, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown, MoreHorizontal, UserX } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, ResourceType } from 'librechat-data-provider';
import { Avatar, Button, DropdownPopup, buttonVariants } from '@librechat/client';
import type { SharedWithMeChat, SharedWithMeChatsResponse, TUser } from 'librechat-data-provider';
import type { MouseEvent } from 'react';
import { useGetStartupConfig, useSharedWithMeChatsQuery } from '~/data-provider';
import TeamTakeOut from '~/components/Teams/TeamTakeOut';
import { useTakeableTeams } from '~/data-provider/Teams';
import { useLocalize, useLocalStorage } from '~/hooks';
import { Collapse } from '~/components/ui';
import { cn } from '~/utils';

/** How many are shown before the rest are asked for, so a long list never pushes the person's own chats away. */
const SHOWN_FIRST = 5;

interface SharedRowProps {
  chat: SharedWithMeChat;
  onOpen: (event: MouseEvent, shareId: string) => void;
}

const SharedRow = memo(({ chat, onOpen }: SharedRowProps) => {
  const localize = useLocalize();
  const title = chat.title || localize('com_ui_untitled');
  const { name, avatar } = chat.sharedBy;
  const sharer = useMemo(() => ({ name, username: name, avatar }) as TUser, [name, avatar]);
  const label = name ? localize('com_ui_shared_chat_by', { title, name }) : title;
  /* TENANT-ONLY: a member who may take things out of a team takes this chat out of it from its row. */
  /* Asked once the row's menu is reached, never for a row merely listed. */
  const [reached, setReached] = useState(false);
  const takeable = useTakeableTeams(ResourceType.SHARED_LINK, chat.linkId, reached);
  const [takingFrom, setTakingFrom] = useState<{ id: string; name: string } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();

  /* Not an `li`: the app's styles draw a link inside one as a link in running text (`mobile.css`, `li a`). */
  return (
    <div role="listitem" className="flex items-center gap-1">
      <Link
        to={`/share/${chat.shareId}`}
        onClick={(event) => onOpen(event, chat.shareId)}
        title={label}
        aria-label={chat.seen ? label : `${label}, ${localize('com_ui_unread')}`}
        data-testid="shared-chat-row"
        className="text-text-primary hover:bg-surface-nav-hover focus-visible:ring-text-primary flex h-12 min-w-0 flex-1 items-center gap-2 rounded-lg ps-1 pe-2 no-underline outline-hidden focus-visible:ring-2 focus-visible:ring-inset md:h-9"
      >
        {/* The desktop column is narrow: the picture names the sharer there, and the title has the width. */}
        <span aria-hidden="true" title={name || undefined} className="flex shrink-0">
          <Avatar user={sharer} size={20} />
        </span>
        <span className={cn('min-w-0 flex-1 truncate', !chat.seen && 'font-semibold')}>
          {title}
        </span>
        {name !== '' && (
          <span className="text-text-secondary max-w-[40%] shrink-0 truncate text-xs md:hidden">
            {name}
          </span>
        )}
        {!chat.seen && (
          <span
            aria-hidden="true"
            data-testid="shared-chat-unread-dot"
            className="bg-status-info size-2 shrink-0 rounded-full"
          />
        )}
      </Link>
      {takeable.mayTake ? (
        <>
          <DropdownPopup
            portal={true}
            focusLoop={true}
            unmountOnHide={true}
            menuId={menuId}
            isOpen={menuOpen}
            setIsOpen={(open) => {
              setMenuOpen(open);
              if (open) {
                setReached(true);
              }
            }}
            trigger={
              <Ariakit.MenuButton
                aria-label={`${localize('com_ui_more_options')}: ${title}`}
                onFocus={() => setReached(true)}
                className="text-text-secondary hover:bg-surface-nav-hover focus-visible:ring-text-primary flex size-11 shrink-0 items-center justify-center rounded-lg outline-hidden focus-visible:ring-2 focus-visible:ring-inset md:size-9"
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
            items={
              takeable.teams.length > 0
                ? takeable.teams.map((team) => ({
                    label: localize('com_audience_team_take_out', { team: team.name }),
                    icon: <UserX className="text-text-secondary size-4" aria-hidden="true" />,
                    onClick: () => setTakingFrom(team),
                  }))
                : [
                    {
                      label: localize(
                        takeable.loading ? 'com_ui_loading' : 'com_audience_team_take_none',
                      ),
                      disabled: true,
                    },
                  ]
            }
          />
          <TeamTakeOut
            resourceType={ResourceType.SHARED_LINK}
            resourceId={chat.linkId}
            name={title}
            team={takingFrom}
            onClose={() => setTakingFrom(null)}
          />
        </>
      ) : null}
    </div>
  );
});

SharedRow.displayName = 'SharedRow';

const NONE: SharedWithMeChat[] = [];

/**
 * TENANT-ONLY: the chats colleagues shared with this person, and whether the list has its answer: the column is held until it does,
 * so the section does not push the chats down under a pointer already on them. Off where sharing is, which is an answer too.
 */
export function useSharedWithMe(isAuthenticated: boolean): {
  chats: SharedWithMeChat[];
  isIn: boolean;
} {
  const { data: startupConfig } = useGetStartupConfig();
  const enabled = startupConfig?.sharedLinksEnabled === true;
  const { data, isFetched } = useSharedWithMeChatsQuery({ enabled: isAuthenticated && enabled });
  return { chats: data?.chats ?? NONE, isIn: startupConfig != null && (!enabled || isFetched) };
}

interface SharedWithMeSectionProps {
  chats: SharedWithMeChat[];
  toggleNav: (afterSlide?: () => void) => void;
}

/** Drawn only when something is shared with the person. */
const SharedWithMeSection = ({ chats, toggleNav }: SharedWithMeSectionProps) => {
  const localize = useLocalize();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [isExpanded, setIsExpanded] = useLocalStorage('sharedWithMeExpanded', true);
  const [showAll, setShowAll] = useState(false);

  const openChat = useCallback(
    (event: MouseEvent, shareId: string) => {
      /* The copy kept from an earlier visit may be older than what the owner has since updated. */
      queryClient.removeQueries([QueryKeys.sharedMessages, shareId]);
      queryClient.setQueryData<SharedWithMeChatsResponse>(
        [QueryKeys.sharedWithMeChats],
        (current) =>
          current && {
            chats: current.chats.map((chat) =>
              chat.shareId === shareId ? { ...chat, seen: true } : chat,
            ),
          },
      );
      if (event.metaKey || event.ctrlKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      toggleNav(() => navigate(`/share/${shareId}`));
    },
    [navigate, queryClient, toggleNav],
  );

  if (chats.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col px-3 pt-3 text-sm" data-testid="shared-with-me">
      <div className="flex h-8 w-full items-center pe-1">
        <button
          type="button"
          onClick={() => setIsExpanded(!isExpanded)}
          className={cn(buttonVariants({ variant: 'section-header' }), 'group min-w-0 flex-1')}
          aria-expanded={isExpanded}
        >
          <span className="truncate select-none">{localize('com_ui_shared_with_you')}</span>
          <ChevronDown
            className={cn(
              'h-3 w-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none',
              isExpanded ? '' : '-rotate-90',
            )}
            aria-hidden="true"
          />
        </button>
      </div>

      <Collapse open={isExpanded}>
        <div role="list" className="flex flex-col pt-0.5">
          {(showAll ? chats : chats.slice(0, SHOWN_FIRST)).map((chat) => (
            <SharedRow key={chat.shareId} chat={chat} onOpen={openChat} />
          ))}
        </div>
        {chats.length > SHOWN_FIRST && (
          <Button
            type="button"
            variant="section-action"
            size="xs"
            onClick={() => setShowAll(!showAll)}
            aria-expanded={showAll}
            className="flex w-full justify-start max-md:h-11"
          >
            {localize(showAll ? 'com_ui_show_less' : 'com_ui_show_all')}
          </Button>
        )}
      </Collapse>
    </div>
  );
};

export default memo(SharedWithMeSection);
