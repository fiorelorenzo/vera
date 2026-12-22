import { Link } from 'react-router-dom';
import { ResourceType } from 'librechat-data-provider';
import { useGetResourcePermissionsQuery } from 'librechat-data-provider/react-query';
import type { TChatProject } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useProjectQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import useWho from './useWho';

/** Under the name: the voice it is bound to, where it sits and who reads it. */
export default function Meta({ project }: { project: TChatProject }) {
  const localize = useLocalize();
  const { voiceName } = useWho();
  const { data: parent } = useProjectQuery(project.parentProjectId);
  const { data: permissions } = useGetResourcePermissionsQuery(ResourceType.PROJECT, project._id, {
    enabled: !project.access,
    retry: false,
  });
  let who: TranslationKeys = 'com_ui_project_only_you';
  if (project.access) {
    who = project.access === 'editor' ? 'com_ui_project_shared_edit' : 'com_ui_project_shared_read';
  } else if ((permissions?.principals.length ?? 0) > 0) {
    who = 'com_ui_project_shared';
  }
  return (
    <p className="text-text-secondary text-xs">
      {project.voice ? <span>{voiceName(project.voice)} · </span> : null}
      {parent ? (
        <span>
          <Link className="underline" to={`/projects/${parent._id}`}>
            {localize('com_ui_project_inside', { name: parent.name })}
          </Link>
          {' · '}
        </span>
      ) : null}
      <span>{localize(who)}</span>
    </p>
  );
}
