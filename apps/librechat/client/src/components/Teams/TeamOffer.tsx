import { useState } from 'react';
import { Users } from 'lucide-react';
import { Button } from '@librechat/client';
import { useTeams } from '~/data-provider/Teams';
import CreateTeamDialog from './CreateTeamDialog';
import { useLocalize } from '~/hooks';

/**
 * In a share panel, under who sees the thing, when it is shared with two or more people: the offer to make the first team.
 * Only to who may make one, and only before there is one.
 */
export default function TeamOffer() {
  const localize = useLocalize();
  const [creating, setCreating] = useState(false);
  const list = useTeams();

  /* While the team is being made the offer stays: the list names the new team before the dialog has taken the person to it. */
  if (!creating && (!list?.mayMake || list.teams.length > 0)) {
    return null;
  }

  return (
    <div
      data-testid="team-offer"
      className="border-border-light bg-surface-secondary flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-1"
    >
      <Users className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
      <p className="text-text-secondary min-w-0 flex-1 text-xs">{localize('com_teams_offer')}</p>
      <Button
        type="button"
        variant="text-action"
        className="min-h-11"
        onClick={() => setCreating(true)}
      >
        {localize('com_teams_create')}
      </Button>
      <CreateTeamDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}
