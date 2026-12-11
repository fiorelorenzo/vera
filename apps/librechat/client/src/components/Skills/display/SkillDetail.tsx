import React, { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { Pencil, Trash2, EarthIcon, FileText } from 'lucide-react';
import type { TSkill } from 'librechat-data-provider';
import { cn } from '~/utils';
import { useLocalize, useAuthContext, useSkillPermissions, useSkillActiveState } from '~/hooks';
import { useListSkillFilesQuery } from '~/data-provider';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import SkillMarkdownRenderer from './SkillMarkdownRenderer';
import { ShareSkill } from '../buttons';
import DeleteSkillDialog from '../dialogs/DeleteSkill';
import { parseFrontmatter } from '../utils';
import ViewToggle from './ViewToggle';
// TENANT-ONLY (LOR-924): who wrote the skill and who changed it last, who gets it, and its history.
import { SkillBoxes, SkillLine, SkillNotice, useSkillFacts } from '../library/SkillReach';
import { AvailabilitySection } from '../library/Availability';
import { USAGE_DAYS, useSkillUsage } from '../library/api';

interface SkillDetailProps {
  skill: TSkill;
  onEdit?: () => void;
  onDelete?: () => void;
}

const SKIP_KEYS = new Set(['name', 'description']);

/** The files a skill carries besides SKILL.md, each opening in the panel (`?file=`). */
function SkillFiles({ skill }: { skill: TSkill }) {
  const localize = useLocalize();
  const files = useListSkillFilesQuery(skill._id, { enabled: true });
  const list = files.data?.files ?? [];
  if (list.length === 0) {
    return null;
  }
  return (
    <section aria-label={localize('com_skills_files_title')} className="flex flex-col gap-1">
      <h2 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
        {localize('com_skills_files_title')}
      </h2>
      <ul className="flex flex-col">
        {list.map((file) => (
          <li key={file._id}>
            <Link
              to={`/skills/${skill._id}?file=${encodeURIComponent(file.relativePath)}`}
              className="text-text-primary hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 items-center gap-2 rounded-md px-1 text-sm focus-visible:ring-2 focus-visible:outline-none"
            >
              <FileText className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{file.relativePath}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * One skill in the side panel of the Skill page: its name and where it comes from, Modifica as the one neutral action with the rest in a
 * three-dot menu (Elimina in red, confirmed in a dialog), where it arrives with the person's own pause, how much it is used, and its text.
 * Share is only where sharing is allowed: a skill of the library is never shared (docs/skills.md).
 */
export default function SkillDetail({ skill, onEdit, onDelete }: SkillDetailProps) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const permissions = useSkillPermissions(skill);
  const { isActive, toggle } = useSkillActiveState();
  const usage = useSkillUsage();
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered');
  const [confirming, setConfirming] = useState(false);
  const paused = !isActive(skill);
  const facts = useSkillFacts(skill);
  // An external skill's text is its source's: it is neither edited nor deleted here (its audience is).
  const ownText = facts.origin.key !== 'vendored';
  const canEdit = permissions.canEdit && ownText && onEdit != null;
  const canDelete = permissions.canDelete && ownText && onDelete != null;
  const used = usage.data?.get(skill.name) ?? (usage.isSuccess ? 0 : null);

  const isPublic = skill.isPublic === true;
  const isShared = skill.author !== user?.id && Boolean(skill.authorName);

  const { fields: frontmatterFields, body: cleanBody } = useMemo(
    () => parseFrontmatter(skill.body ?? '', SKIP_KEYS),
    [skill.body],
  );

  return (
    <article className="flex min-w-0 flex-col gap-4 p-4" aria-label={skill.name}>
      <div className="flex flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-text-primary truncate text-lg font-semibold" title={skill.name}>
            {skill.name}
          </h2>
          {isPublic ? (
            <EarthIcon
              className="text-accent-primary size-5 shrink-0"
              aria-label={localize('com_ui_skill_sr_public')}
            />
          ) : null}
        </div>
        {facts.active ? <SkillLine skill={skill} /> : null}
        {!facts.active && isShared ? (
          <p className="text-text-secondary text-xs">
            {localize('com_ui_by_author', { 0: skill.authorName })}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {canEdit ? (
            <Button type="button" className="min-h-11" onClick={onEdit}>
              <Pencil className="size-4" aria-hidden="true" />
              {localize('com_ui_edit')}
            </Button>
          ) : null}
          <ShareSkill skill={skill} />
          {canDelete ? (
            <RowMenu
              subject={skill.name}
              testId="skill-detail-menu"
              items={[
                {
                  id: 'delete',
                  icon: Trash2,
                  label: localize('com_skills_delete'),
                  destructive: true,
                  onSelect: () => setConfirming(true),
                },
              ]}
            />
          ) : null}
        </div>
      </div>

      {facts.active ? (
        <SkillBoxes skill={skill} paused={paused} onPausedChange={() => toggle(skill)} />
      ) : (
        <>
          <SkillNotice skill={skill} />
          <AvailabilitySection paused={paused} onChange={() => toggle(skill)} />
        </>
      )}

      <p className="text-text-secondary text-sm" data-testid="skill-usage">
        {used === null
          ? localize('com_skills_usage_unknown')
          : localize(used === 1 ? 'com_skills_usage_one' : 'com_skills_usage_other', {
              count: used,
              days: USAGE_DAYS,
            })}
      </p>

      <div className="flex flex-col gap-1">
        <h2 className="text-text-secondary text-xs leading-4">{localize('com_ui_description')}</h2>
        <p className="text-text-secondary text-sm whitespace-pre-wrap">{skill.description}</p>
      </div>

      <SkillFiles skill={skill} />

      <div className="flex items-center gap-3 py-1">
        <hr className="border-border-medium flex-1" />
        <ViewToggle viewMode={viewMode} setViewMode={setViewMode} />
      </div>

      {viewMode === 'rendered' && frontmatterFields.length > 0 && (
        <div className="grid grid-cols-[max-content_1fr] items-baseline gap-x-8 gap-y-2 pb-2">
          {frontmatterFields.map(({ key, value }) => (
            <React.Fragment key={key}>
              <span className="text-text-secondary text-xs">{key}</span>
              <span className="text-text-primary text-sm">{value}</span>
            </React.Fragment>
          ))}
        </div>
      )}

      <div className={cn('min-w-0')}>
        {viewMode === 'rendered' ? (
          <SkillMarkdownRenderer
            content={cleanBody}
            skillId={skill._id}
            currentFilePath="SKILL.md"
          />
        ) : (
          <pre className="text-text-primary font-mono text-sm leading-relaxed whitespace-pre-wrap">
            {skill.body ?? ''}
          </pre>
        )}
      </div>

      {confirming ? (
        <DeleteSkillDialog
          skillId={skill._id}
          skillName={skill.name}
          onClose={() => setConfirming(false)}
          onDeleted={onDelete}
        />
      ) : null}
    </article>
  );
}
