/**
 * TENANT-ONLY. Handing a team over: the other person is made owner first and only then does one step down, so the team is
 * never without one. Where the second step fails there are two owners, the dialog says so and offers that step again.
 */
import { useId, useState } from 'react';
import { useToastContext } from '@librechat/client';
import type { TeamDetail, TeamPerson } from '~/data-provider/Teams';
import { teamsApi, useTeamWrite } from '~/data-provider/Teams';
import { roleName, teamErrorKey } from './model';
import ConfirmDialog from './ConfirmDialog';
import { useLocalize } from '~/hooks';

export default function HandOverDialog({
  detail,
  me,
  onClose,
}: {
  detail: TeamDetail;
  me: TeamPerson;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const group = useId();
  const { showToast } = useToastContext();
  const { team, people, roles } = detail;
  const others = people.filter((person) => person.userId !== me.userId);
  const [picked, setPicked] = useState(others[0]?.userId ?? '');
  /** The person already made owner, when the step down is still to be done. */
  const [promoted, setPromoted] = useState<TeamPerson | null>(null);
  /* What one keeps: one's other roles, else administrator, so one stays in the team. */
  const besides = me.roles.filter((key) => key !== 'owner');
  const kept = besides.length > 0 ? besides : ['administrator'];
  const keptNames = kept
    .map((key) =>
      roleName(
        roles.find((role) => role.key === key),
        key,
        localize,
      ),
    )
    .join(', ');

  const promote = useTeamWrite((person: TeamPerson) =>
    teamsApi.setRoles(team.id, person.userId, [...new Set([...person.roles, 'owner'])]),
  );
  const stepDown = useTeamWrite(() => teamsApi.setRoles(team.id, me.userId, kept));
  const chosen = others.find((person) => person.userId === picked);

  const give = (to: TeamPerson) =>
    stepDown.mutate(undefined, {
      onSuccess: () => {
        showToast({
          message: localize('com_teams_hand_over_done', { name: to.name, role: keptNames }),
          status: 'success',
        });
        onClose();
      },
    });

  const confirm = () => {
    if (promoted) {
      give(promoted);
      return;
    }
    if (chosen) {
      promote.mutate(chosen, {
        onSuccess: () => {
          setPromoted(chosen);
          give(chosen);
        },
      });
    }
  };

  const failure = promoted ? stepDown.error : promote.error;

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      testId="team-hand-over"
      title={localize('com_teams_hand_over_title', { team: team.name })}
      confirmLabel={localize(
        promoted && stepDown.error != null ? 'com_ui_retry' : 'com_teams_hand_over_confirm',
      )}
      busy={promote.isLoading || stepDown.isLoading}
      disabled={!chosen && !promoted}
      error={failure != null ? localize(teamErrorKey(failure)) : null}
      onConfirm={confirm}
    >
      {promoted ? (
        <p className="text-text-primary" role={stepDown.error != null ? 'alert' : undefined}>
          {localize(
            stepDown.error != null ? 'com_teams_hand_over_half' : 'com_teams_hand_over_going',
            { name: promoted.name },
          )}
        </p>
      ) : (
        <>
          <p>{localize('com_teams_hand_over_body', { role: keptNames })}</p>
          <fieldset className="flex flex-col">
            <legend className="sr-only">{localize('com_teams_hand_over_to')}</legend>
            {others.map((person) => (
              <label
                key={person.userId}
                className="border-border-light flex min-h-11 items-center gap-3 border-b py-1"
              >
                <input
                  type="radio"
                  name={group}
                  value={person.userId}
                  checked={picked === person.userId}
                  onChange={() => setPicked(person.userId)}
                  className="accent-text-primary size-4"
                />
                <span className="min-w-0">
                  <span className="text-text-primary block text-sm font-medium">{person.name}</span>
                  <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">
                    {person.email}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </ConfirmDialog>
  );
}
