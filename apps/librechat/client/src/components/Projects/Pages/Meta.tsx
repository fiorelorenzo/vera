import { Link } from 'react-router-dom';
import type { TChatProject } from 'librechat-data-provider';
import { useProjectQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import useWho from './useWho';

/** Under the name: the voice it is bound to, where it sits and who reads it. */
export default function Meta({ project }: { project: TChatProject }) {
  const localize = useLocalize();
  const { voiceName } = useWho();
  const { data: parent } = useProjectQuery(project.parentProjectId);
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
      <span>{localize('com_ui_project_only_you')}</span>
    </p>
  );
}
