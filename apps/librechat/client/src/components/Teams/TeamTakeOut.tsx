import { useQueryClient } from '@tanstack/react-query';
import { useToastContext } from '@librechat/client';
import { PrincipalType, QueryKeys, ResourceType } from 'librechat-data-provider';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import { TEAMS_KEY } from '~/data-provider/Teams';
import ConfirmDialog from './ConfirmDialog';
import { useLocalize } from '~/hooks';

/** The yes before a member takes a project or a chat out of one of their teams; it stays with whoever shared it. */
export default function TeamTakeOut({
  resourceType,
  resourceId,
  name,
  team,
  onClose,
  onDone,
}: {
  resourceType: ResourceType.PROJECT | ResourceType.SHARED_LINK;
  resourceId: string;
  /** The thing's name, which the question says. */
  name: string;
  /** The team it is taken out of; null while nothing is asked. */
  team: { id: string; name: string } | null;
  onClose: () => void;
  /** Once it is out, for a page the person may not reach any more. */
  onDone?: () => void;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const update = useUpdateResourcePermissionsMutation();
  if (team == null) {
    return null;
  }
  const take = async () => {
    try {
      await update.mutateAsync({
        resourceType,
        resourceId,
        data: { updated: [], removed: [{ type: PrincipalType.TEAM, id: team.id }] },
      });
    } catch {
      showToast({ message: localize('com_ui_permissions_failed_update'), status: 'error' });
      return;
    }
    await Promise.all([
      client.invalidateQueries([
        resourceType === ResourceType.PROJECT ? QueryKeys.projects : QueryKeys.sharedWithMeChats,
      ]),
      client.invalidateQueries([...TEAMS_KEY, 'takeable']),
    ]);
    onClose();
    onDone?.();
  };
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title={localize('com_audience_team_take_out_named', { name, team: team.name })}
      confirmLabel={localize('com_audience_team_take')}
      onConfirm={() => void take()}
      busy={update.isLoading}
      destructive
      testId="team-take-out"
    >
      <p>
        {localize(
          resourceType === ResourceType.PROJECT
            ? 'com_audience_team_take_out_body'
            : 'com_audience_chat_team_take_out_body',
          { team: team.name },
        )}
      </p>
    </ConfirmDialog>
  );
}
