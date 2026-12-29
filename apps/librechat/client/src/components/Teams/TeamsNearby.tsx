import { useId, useState } from 'react';
import { Plus, Users } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { Button } from '@librechat/client';
import { useTeams } from '~/data-provider/Teams';
import CreateTeamDialog from './CreateTeamDialog';
import { useLocalize } from '~/hooks';
import TeamMark from './TeamMark';
import { cn } from '~/utils';

/**
 * Teams where a person's own things are listed: before the first, one quiet line to make it, offered only to who may; after,
 * the person's teams by name, the name opening the team's page. Nothing at all while the head has not said there are teams.
 */
export default function TeamsNearby({
  onNavigate,
  className,
}: {
  /** The column of a phone closes when a team is opened. */
  onNavigate?: () => void;
  className?: string;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const { pathname } = useLocation();
  const [creating, setCreating] = useState(false);
  const list = useTeams();

  if (!list || (!list.mayMake && !list.teams?.length)) {
    return null;
  }
  const { teams, mayMake } = list;
  const row = 'flex w-full justify-start max-md:min-h-11';

  return (
    <div className={cn('flex flex-col gap-1', className)} data-testid="teams-nearby">
      {teams.length === 0 ? (
        <Button
          type="button"
          variant="section-action"
          size="sm"
          className={row}
          onClick={() => setCreating(true)}
        >
          <Users className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{localize('com_teams_create')}</span>
        </Button>
      ) : (
        <nav aria-labelledby={headingId} className="flex flex-col gap-1">
          <div className="flex min-h-8 items-center justify-between gap-2">
            <p id={headingId} className="text-text-secondary text-xs font-semibold">
              {localize('com_teams_yours')}
            </p>
            {mayMake ? (
              <Button
                type="button"
                variant="section-add"
                size="icon-sm"
                className="max-md:size-11"
                aria-label={localize('com_teams_create')}
                onClick={() => setCreating(true)}
              >
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          {teams.map((team) => {
            const current = pathname === `/teams/${team.id}`;
            return (
              <Link
                key={team.id}
                to={`/teams/${team.id}`}
                onClick={() => onNavigate?.()}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'text-text-primary flex min-h-9 items-center gap-2 rounded-lg px-2 text-sm max-md:min-h-11',
                  'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2',
                  current ? 'bg-surface-active-alt' : 'hover:bg-surface-hover',
                )}
              >
                <TeamMark name={team.name} className="size-5" />
                <span className="min-w-0 truncate">{team.name}</span>
              </Link>
            );
          })}
        </nav>
      )}
      <CreateTeamDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={() => onNavigate?.()}
      />
    </div>
  );
}
