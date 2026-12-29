import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Folder, MessageSquare, UserX } from 'lucide-react';
import { Button } from '@librechat/client';
import { ResourceType } from 'librechat-data-provider';
import type { Team, TeamThing } from '~/data-provider/Teams';
import { useTeamThings } from '~/data-provider/Teams';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import TeamTakeOut from './TeamTakeOut';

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
                <Link
                  to={thing.path}
                  className="text-text-primary block truncate text-sm font-medium no-underline hover:underline"
                >
                  {thing.name || localize('com_ui_untitled')}
                </Link>
                <span className="text-text-secondary block truncate text-xs">
                  {[kind, from].filter(Boolean).join(' · ')}
                </span>
              </span>
              {thing.mayTake ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-9 shrink-0 max-md:size-11"
                  aria-label={localize('com_teams_shared_take_named', {
                    name: thing.name,
                    team: team.name,
                  })}
                  onClick={() => setTaking(thing)}
                >
                  <UserX className="size-4" aria-hidden="true" />
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <TeamTakeOut
        resourceType={taking?.kind === 'chat' ? ResourceType.SHARED_LINK : ResourceType.PROJECT}
        resourceId={taking?.id ?? ''}
        team={taking == null ? null : { id: team.id, name: team.name }}
        onClose={() => setTaking(null)}
        onDone={() => void query.refetch()}
      />
    </>
  );
}
