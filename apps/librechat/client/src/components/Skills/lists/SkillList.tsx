import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronRight, Sparkles } from 'lucide-react';
import type { TSkillSummary } from 'librechat-data-provider';
import SkillListItem from './SkillListItem';
import { useLocalize } from '~/hooks';
import type { Origin, Reach } from '../library/model';

interface SkillListProps {
  /** TENANT-ONLY (LOR-924): each skill with where it comes from and who gets it. */
  rows: Array<{ skill: TSkillSummary; origin: Origin; reach: Reach }>;
  activeSkillId?: string;
  /** TENANT-ONLY (LOR-727): what an empty list says when a filter hides every skill. */
  emptyText?: string;
}

/** The skill list, straight under the filter: no heading and no collapsible, the filter already says which skills these are. */
export default function SkillList({ rows, activeSkillId, emptyText }: SkillListProps) {
  const localize = useLocalize();
  const [searchParams] = useSearchParams();
  const activeFile = searchParams.get('file');
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(activeSkillId ?? null);

  return (
    <div className="flex flex-col gap-px">
      {rows.length === 0 ? (
        <p className="text-text-secondary px-3 py-4 text-center text-xs">
          {emptyText ?? localize('com_ui_skills_empty')}
        </p>
      ) : (
        rows.map(({ skill, origin, reach }) => (
          <SkillListItem
            key={skill._id}
            skill={skill}
            origin={origin}
            reach={reach}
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
