import { apiBaseUrl, ResourceType } from 'librechat-data-provider';
import type { TChatProject } from 'librechat-data-provider';
import {
  useProjectFilesQuery,
  useProjectPagesQuery,
  useProjectProposalsQuery,
  useProjectRepositoriesQuery,
} from '~/data-provider';
import GrantAudience from '~/components/Sharing/GrantAudience';
import { useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';

/**
 * What a member will find in the project, counted from what the page already reads. Mounted only while the panel is open.
 * Their own chats never go with it.
 */
function ProjectSees({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const lang = useLang();
  const pages = useProjectPagesQuery(projectId).data?.pages.length ?? 0;
  const files = useProjectFilesQuery(projectId).data?.length ?? 0;
  const repositories = useProjectRepositoriesQuery(projectId, true).data?.repositories.length ?? 0;
  const proposals = useProjectProposalsQuery(projectId).data?.proposals.length ?? 0;
  const counted = [
    pages > 0 && localize('com_audience_pages', { count: pages }),
    files > 0 && localize('com_audience_files', { count: files }),
    repositories > 0 && localize('com_audience_repositories', { count: repositories }),
    proposals > 0 && localize('com_audience_proposals', { count: proposals }),
  ].filter((part): part is string => part !== false);
  if (counted.length === 0) {
    return <>{localize('com_audience_sees_project_plain')}</>;
  }
  return (
    <>
      {localize('com_audience_sees_project', { list: new Intl.ListFormat(lang).format(counted) })}
    </>
  );
}

export default function ProjectAudience({
  project,
}: {
  project: Pick<TChatProject, '_id' | 'name'>;
}) {
  return (
    <GrantAudience
      resourceType={ResourceType.PROJECT}
      resourceDbId={project._id}
      name={project.name}
      testId="project-share"
      copyUrl={new URL(`${apiBaseUrl()}/projects/${project._id}`, window.location.origin).href}
      sees={<ProjectSees projectId={project._id} />}
      ownerRow
    />
  );
}
