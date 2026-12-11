import { AlertTriangle } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { ENTER } from '../ui';
import type { CatalogSkill } from '../useTeamSkills';
import { OriginTag, UsedBy } from './UsedBy';

/**
 * A skill the administrator reads and does not edit here (LOR-727): a product skill ships with the product, a learned one is
 * the assistant's and is managed from chat. Name, its "Use when" line, the origin tag, the Used by pair and one line saying why
 * there is no Edit.
 */
export function CatalogRow({ skill }: { skill: CatalogSkill }) {
  const localize = useLocalize();
  return (
    <li className={cn('flex flex-col gap-1 py-4', ENTER)}>
      <span className="block text-sm font-semibold break-words">{skill.name}</span>
      {skill.error ? (
        <p className="text-text-primary flex items-start gap-1.5 text-sm">
          <AlertTriangle
            aria-hidden="true"
            className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
          />
          <span>
            {localize('com_tenant_settings_skills_unreadable')} {skill.error}
          </span>
        </p>
      ) : (
        <p className="text-text-secondary truncate text-sm" title={skill.description}>
          {skill.description}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <OriginTag origin={skill.origin} group={skill.group} />
        <UsedBy voices={skill.voices} agents={skill.agents} voiceNames={skill.voiceNames} />
      </div>
      <p className="text-text-secondary text-xs">
        {localize(
          skill.origin === 'product'
            ? 'com_tenant_settings_skills_why_product'
            : 'com_tenant_settings_skills_why_learned',
        )}
      </p>
    </li>
  );
}
