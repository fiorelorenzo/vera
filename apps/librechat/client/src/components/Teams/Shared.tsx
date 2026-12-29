import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Link } from 'react-router-dom';
import { Folder, MessageSquare, MoreHorizontal, UserX } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import { ResourceType } from 'librechat-data-provider';
import type { Team, TeamThing } from '~/data-provider/Teams';
import { useTeamThings } from '~/data-provider/Teams';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import TeamTakeOut from './TeamTakeOut';

/** The row's menu: what may be done with a thing from the team's page. */
function RowMenu({ thing, team, onTake }: { thing: TeamThing; team: Team; onTake: () => void }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={
        <Ariakit.MenuButton
          aria-label={`${localize('com_ui_more_options')}: ${thing.name}`}
          className="text-text-secondary hover:bg-surface-hover focus-visible:ring-text-primary flex size-9 shrink-0 items-center justify-center rounded-lg outline-hidden focus-visible:ring-2 focus-visible:ring-inset max-md:size-11"
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={[
        {
          label: localize('com_audience_team_take_out', { team: team.name }),
          icon: <UserX className="text-text-secondary size-4" aria-hidden="true" />,
          onClick: onTake,
        },
      ]}
    />
  );
}

/** What the team was given: its projects and chats, each opening where it lives, with the take-out for whoever may. */
export default function Shared({ team }: { team: Team }) {
  const localize = useLocalize();
  const query = useTeamThings(team.id);
  const [taking, setTaking] = useState<TeamThing | null>(null);

  if (query.isError) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-text-secondary text-sm">
          {localize('com_teams_unread')}
        </p>
        <Button type="button" variant="outline" onClick={() => void query.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }
  if (query.data == null) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (query.data.length === 0) {
    return (
      <p className="text-text-secondary text-sm">
        {localize('com_teams_shared_empty', { team: team.name })}
      </p>
    );
  }
  return (
    <>
      <ul className="flex flex-col" data-testid="team-shared">
        {query.data.map((thing) => {
          const Icon = thing.kind === 'project' ? Folder : MessageSquare;
          const kind = localize(
            thing.kind === 'project' ? 'com_teams_shared_project' : 'com_teams_shared_chat',
          );
          let from: string | null = null;
          if (thing.mine) {
            from = localize('com_teams_shared_mine');
          } else if (thing.from !== '') {
            from = localize('com_teams_shared_from', { name: thing.from });
          }
          return (
            <li
              key={thing.id}
              data-testid={`team-shared-${thing.id}`}
              className="border-border-light flex min-h-14 items-center gap-3 border-b py-2 last:border-b-0"
            >
              <Icon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                {thing.path != null ? (
                  <Link
                    to={thing.path}
                    className="text-text-primary block truncate text-sm font-medium no-underline hover:underline"
                  >
                    {thing.name || localize('com_ui_untitled')}
                  </Link>
                ) : (
                  <span className="text-text-primary block truncate text-sm font-medium">
                    {thing.name || localize('com_ui_untitled')}
                  </span>
                )}
                <span className="text-text-secondary block truncate text-xs">
                  {[kind, from].filter(Boolean).join(' · ')}
                </span>
              </span>
              {thing.mayTake ? (
                <RowMenu thing={thing} team={team} onTake={() => setTaking(thing)} />
              ) : null}
            </li>
          );
        })}
      </ul>
      <TeamTakeOut
        resourceType={taking?.kind === 'chat' ? ResourceType.SHARED_LINK : ResourceType.PROJECT}
        resourceId={taking?.id ?? ''}
        name={taking?.name || localize('com_ui_untitled')}
        team={taking == null ? null : { id: team.id, name: team.name }}
        returnsTo={taking?.owned ? taking.from : undefined}
        onClose={() => setTaking(null)}
        onDone={() => void query.refetch()}
      />
    </>
  );
}
