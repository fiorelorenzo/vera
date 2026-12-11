import { useNavigate, useSearchParams } from 'react-router-dom';
import { useGetSkillByIdQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { Loading } from '~/components/Loading';
import SkillDetail from '../display/SkillDetail';
import SkillFileViewer from '../display/SkillFileViewer';
import SkillState from '../display/SkillState';

/** What the side panel of the Skill page holds for the skill in the address: its detail, or one of its files (`?file=`), or why neither could be read. */
export function SkillPanel({ skillId, onGone }: { skillId: string; onGone: () => void }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const activeFile = params.get('file');
  const skillQuery = useGetSkillByIdQuery(skillId, { enabled: !!skillId });

  if (activeFile) {
    return (
      <SkillFileViewer
        key={`${skillId}:${activeFile}`}
        skillId={skillId}
        relativePath={activeFile}
        skill={skillQuery.data}
      />
    );
  }
  if (skillQuery.isLoading) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (skillQuery.isError || !skillQuery.data) {
    return (
      <SkillState
        variant="error"
        title={localize('com_ui_skill_not_found')}
        description={localize('com_ui_skill_not_found_description')}
      />
    );
  }
  return (
    <SkillDetail
      skill={skillQuery.data}
      onEdit={() => navigate(`/skills/${skillId}/edit`)}
      onDelete={onGone}
    />
  );
}
