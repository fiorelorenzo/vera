import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronRight, Sparkles } from 'lucide-react';
import type { TSkillSummary } from 'librechat-data-provider';
import SkillListItem from './SkillListItem';
import { useLocalize } from '~/hooks';

interface SkillListProps {
  rows: Array<{ skill: TSkillSummary }>;
  activeSkillId?: string;
}

/** The skill list, straight under the filter: no heading and no collapsible, the filter already says which skills these are. */
export default function SkillList({ rows, activeSkillId }: SkillListProps) {
  const localize = useLocalize();
  const [searchParams] = useSearchParams();
  const activeFile = searchParams.get('file');
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(activeSkillId ?? null);

  return (
    <div className="flex flex-col gap-px">
      {rows.length === 0 ? (
        <p className="text-text-secondary px-3 py-4 text-center text-xs">
          {localize('com_ui_skills_empty')}
        </p>
      ) : (
        rows.map(({ skill }) => (
          <SkillListItem
            key={skill._id}
            skill={skill}
            isActive={skill._id === activeSkillId}
            isExpanded={skill._id === expandedSkillId}
            activeFile={skill._id === activeSkillId ? activeFile : null}
            onToggleExpand={(id) => setExpandedSkillId((prev) => (prev === id ? null : id))}
          />
        ))
      )}
    </div>
  );
}
