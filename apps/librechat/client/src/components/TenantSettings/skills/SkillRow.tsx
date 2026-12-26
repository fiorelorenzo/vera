import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { DANGER, ENTER } from '../ui';
import type { TeamSkillSummary } from '../useTeamSkills';
import { OriginTag, UsedBy } from './UsedBy';

/** One team skill as an airy row: its name, what it is for in one line, how big it is and when it last changed. */
export function SkillRow({
  skill,
  canWrite,
  onEdit,
  onRemove,
}: {
  skill: TeamSkillSummary;
  canWrite: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const changed = skill.updatedAt ?? skill.createdAt;
  return (
    <li className={cn('flex flex-col gap-3 py-4 sm:flex-row sm:items-center', ENTER)}>
      <div className="min-w-0 flex-1">
        <span className="block text-sm font-semibold break-words">{skill.name}</span>
        {skill.error ? (
          <p className="text-text-primary mt-0.5 flex items-start gap-1.5 text-sm">
            <AlertTriangle
              aria-hidden="true"
              className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              {localize('com_tenant_settings_skills_unreadable')} {skill.error}
            </span>
          </p>
        ) : (
          <p className="text-text-secondary mt-0.5 truncate text-sm" title={skill.description}>
            {skill.description}
          </p>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <OriginTag origin="team" />
          {/* A team skill reaches every voice and no coding agent (docs/develop/skills.md). */}
          <UsedBy voices={!skill.error} agents={false} />
        </div>
        <p className="text-text-secondary mt-1 text-xs">
          {localize('com_tenant_settings_skills_size', { count: skill.bodyChars })}
          {skill.references.length > 0
            ? ` · ${localize('com_tenant_settings_skills_references', { count: skill.references.length })}`
            : ''}
          {changed
            ? ` · ${localize('com_tenant_settings_skills_changed', {
                date: formatWhen(changed, i18n.language),
              })}`
            : ''}
        </p>
      </div>
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={Boolean(skill.error)}
            aria-label={localize('com_tenant_settings_skills_edit_label', { name: skill.name })}
            onClick={onEdit}
          >
            {localize('com_tenant_settings_skills_edit')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            aria-label={localize('com_tenant_settings_skills_remove_label', { name: skill.name })}
            onClick={onRemove}
          >
            {localize('com_tenant_settings_skills_remove')}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
