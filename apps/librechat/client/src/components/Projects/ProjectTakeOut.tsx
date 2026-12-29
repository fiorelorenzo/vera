import { useQueryClient } from '@tanstack/react-query';
import { useToastContext } from '@librechat/client';
import { PrincipalType, QueryKeys, ResourceType } from 'librechat-data-provider';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import ConfirmDialog from '~/components/Teams/ConfirmDialog';
import { useLocalize } from '~/hooks';

/** The yes before a member takes a project out of one of their teams; it stays with whoever shared it. */
export default function ProjectTakeOut({
  projectId,
  team,
  onClose,
  onDone,
}: {
  projectId: string;
  /** The team it is taken out of; null while nothing is asked. */
  team: { id: string; name: string } | null;
  onClose: () => void;
  /** Once it is out: the person may not reach the project any more. */
  onDone: () => void;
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
        resourceType: ResourceType.PROJECT,
        resourceId: projectId,
        data: { updated: [], removed: [{ type: PrincipalType.TEAM, id: team.id }] },
      });
    } catch {
      showToast({ message: localize('com_ui_permissions_failed_update'), status: 'error' });
      return;
    }
    await client.invalidateQueries([QueryKeys.projects]);
    onClose();
    onDone();
  };
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title={localize('com_audience_team_take_out', { team: team.name })}
      confirmLabel={localize('com_audience_team_take')}
      onConfirm={() => void take()}
      busy={update.isLoading}
      destructive
      testId="project-take-out"
    >
      <p>{localize('com_audience_team_take_out_body', { team: team.name })}</p>
    </ConfirmDialog>
  );
}
