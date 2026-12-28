import { useState } from 'react';
import { Eye, Lock } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import { teamErrorCode, teamsApi, useTeamInvitations, useTeamWrite } from '~/data-provider/Teams';
import type { WaitingInvitation } from '~/data-provider/Teams';
import { invitedRoleNames, teamErrorKey } from './model';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';
import { useLocalize } from '~/hooks';
import TeamMark from './TeamMark';
import { cn } from '~/utils';

function Line({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return (
    <div className="border-border-light flex items-start gap-3 border-t py-3">
      <Icon className="text-text-secondary mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <p className="text-text-primary text-sm font-semibold">{title}</p>
        <p className="text-text-secondary text-sm">{text}</p>
      </div>
    </div>
  );
}

/** What the team will see of who joins, and what stays theirs: said before anybody joins. */
export function TeamSees() {
  const localize = useLocalize();
  return (
    <div className="flex flex-col">
      <Line
        icon={Eye}
        title={localize('com_teams_invitation_seen_title')}
        text={localize('com_teams_invitation_seen')}
      />
      <Line
        icon={Lock}
        title={localize('com_teams_invitation_kept_title')}
        text={localize('com_teams_invitation_kept')}
      />
    </div>
  );
}

/** Accept or decline one invitation, saying what the team will see of the person and what stays theirs. */
function Answer({ invitation, onClose }: { invitation: WaitingInvitation; onClose: () => void }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const accept = useTeamWrite(teamsApi.accept);
  const decline = useTeamWrite(teamsApi.decline);
  const busy = accept.isLoading || decline.isLoading;
  const failure = accept.error ?? decline.error;
  const ended = failure != null && teamErrorCode(failure) === 'ended';
  const role = invitedRoleNames(invitation.roles, localize);
  const team = invitation.team.name;

  return (
    <OGDialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) {
          onClose();
        }
      }}
    >
      <OGDialogContent
        aria-describedby={undefined}
        data-testid="team-invitation-dialog"
        className="flex max-h-[85dvh] w-11/12 max-w-sm flex-col gap-3 overflow-y-auto"
      >
        <OGDialogHeader className="flex flex-col items-center gap-2 text-center">
          <TeamMark name={team} className="size-12 text-lg" />
          <OGDialogTitle className="text-center [overflow-wrap:anywhere]">
            {invitation.from
              ? localize('com_teams_invitation_from', { name: invitation.from.name, team })
              : localize('com_teams_invitation_unnamed', { team })}
          </OGDialogTitle>
        </OGDialogHeader>
        {ended ? (
          <>
            <p role="alert" className="text-text-primary text-center text-sm">
              {localize('com_teams_error_ended')}
            </p>
            <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
              {localize('com_ui_close')}
            </Button>
          </>
        ) : (
          <>
            <p className="text-text-secondary text-center text-sm">
              {`${localize('com_teams_people_count', { count: invitation.people })}. ${localize(
                'com_teams_invitation_as',
                { role },
              )}`}
            </p>
            <TeamSees />
            {failure != null ? (
              <p role="alert" className="text-status-error text-sm">
                {localize(teamErrorKey(failure))}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                type="button"
                variant="submit"
                className="min-h-11 flex-1"
                loading={accept.isLoading}
                disabled={busy}
                onClick={() => {
                  decline.reset();
                  accept.mutate(invitation.id, {
                    onSuccess: ({ team: joined }) => {
                      onClose();
                      navigate(`/teams/${joined.id}`);
                    },
                  });
                }}
              >
                {localize('com_teams_invitation_accept')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 flex-1"
                loading={decline.isLoading}
                disabled={busy}
                onClick={() => {
                  accept.reset();
                  decline.mutate(invitation.id, { onSuccess: onClose });
                }}
              >
                {localize('com_teams_invitation_decline')}
              </Button>
            </div>
            <p className="text-text-secondary text-center text-xs">
              {localize('com_teams_invitation_leave_later')}
            </p>
          </>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}

/** What waits for the signed-in person's answer, as a small card that opens it. Nothing where nothing waits. */
export default function TeamInvitations({ className }: { className?: string }) {
  const localize = useLocalize();
  const lang = useLang();
  const invitations = useTeamInvitations();
  const [open, setOpen] = useState<WaitingInvitation | null>(null);

  return (
    <>
      {invitations.length > 0 ? (
        <div
          data-testid="team-invitations"
          className={cn(
            'border-border-light bg-surface-primary divide-border-light w-full divide-y rounded-lg border text-left',
            className,
          )}
        >
          {invitations.map((invitation) => (
            <div key={invitation.id} className="flex items-center gap-3 px-4 py-2">
              <TeamMark name={invitation.team.name} />
              <div className="min-w-0 flex-1">
                <p className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
                  {invitation.from
                    ? localize('com_teams_invitation_from', {
                        name: invitation.from.name,
                        team: invitation.team.name,
                      })
                    : localize('com_teams_invitation_unnamed', { team: invitation.team.name })}
                </p>
                <p className="text-text-secondary text-xs">
                  {localize('com_teams_invite_ends', { date: formatDay(invitation.endsAt, lang) })}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 shrink-0"
                onClick={() => setOpen(invitation)}
              >
                {localize('com_teams_invitation_open')}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      {open ? <Answer key={open.id} invitation={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}
