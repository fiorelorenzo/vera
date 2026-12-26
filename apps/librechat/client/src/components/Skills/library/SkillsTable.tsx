import { useTranslation } from 'react-i18next';
import { Pause, Trash2 } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn, formatDay } from '~/utils';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { USAGE_DAYS } from './api';
import type { Directory } from './directory';
import type { SkillRow } from './useSkillRows';
import { originTag, reachWords } from './words';

/** "14 nov" in the reader's language, with the year when it is not this year's; a dash where there is no day. */
export function dayOf(iso: string | null | undefined, lang: string): string {
  return formatDay(iso, lang) || '\u2013';
}

/**
 * The skills as the shared frame draws a list (2026-12-01, one frame): a grid of Name, Origine, Arriva a, Ultima modifica and Usata in 30 giorni from
 * 768px, a card per skill under it. A row shows one neutral main action (Modifica where the text is the person's, Apri where it is not) and puts the
 * other, Elimina, in a three-dot menu in red. The name opens the detail in the side panel.
 */
export function SkillsTable({
  rows,
  activeId,
  directory,
  usage,
  canWrite,
  isPaused,
  onOpen,
  onEdit,
  onDelete,
  compact = false,
}: {
  rows: SkillRow[];
  activeId?: string;
  directory: Directory;
  /** Conversations per skill name; undefined while they are read or when the service could not: a dash, never a made-up zero. */
  usage: Map<string, number> | undefined;
  /** The person may write their library (so Modifica and Elimina are theirs to use). */
  canWrite: boolean;
  isPaused: (row: SkillRow) => boolean;
  onOpen: (row: SkillRow) => void;
  onEdit: (row: SkillRow) => void;
  onDelete: (row: SkillRow) => void;
  /** A skill is open beside the list: the columns that the panel repeats (when it changed, how much it is used) leave, and the origin goes under the name. */
  compact?: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const columns = compact ? 'skillsCompact' : 'skills';
  const headers = [
    { id: 'name', label: localize('com_skills_col_name') },
    ...(compact ? [] : [{ id: 'origin', label: localize('com_skills_col_origin') }]),
    { id: 'reach', label: localize('com_skills_reach_title') },
    ...(compact
      ? []
      : [
          { id: 'changed', label: localize('com_skills_col_changed') },
          { id: 'used', label: localize('com_skills_col_used', { days: USAGE_DAYS }) },
        ]),
    { id: 'actions', label: localize('com_skills_col_actions') },
  ];
  return (
    <Grid
      label={localize('com_skills_table_label')}
      columns={columns}
      testId="skills-table"
      headers={headers}
    >
      {rows.map((row) => {
        const { skill, origin, reach, entry } = row;
        const open = skill._id === activeId;
        const ownText = ['authored', 'agent', 'app', 'learned'].includes(origin.key);
        const editable = ownText && canWrite;
        const used = usage?.get(skill.name) ?? (usage ? 0 : null);
        const originChip = (
          <span className="bg-surface-tertiary text-text-secondary rounded-md px-1.5 py-0.5 text-xs">
            {originTag(localize, origin)}
          </span>
        );
        return (
          <GridRow
            key={skill._id}
            columns={columns}
            testId={`skill-row-${skill._id}`}
            state={open ? 'open' : undefined}
            className={cn(open && 'bg-surface-secondary')}
          >
            <Cell>
              <button
                type="button"
                aria-current={open ? 'true' : undefined}
                data-testid={`skill-open-${skill._id}`}
                onClick={() => onOpen(row)}
                className="focus-visible:ring-text-primary block min-h-11 w-full min-w-0 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
              >
                <span className="text-text-primary block truncate text-sm font-medium">
                  {skill.name}
                </span>
                <span className="text-text-secondary line-clamp-2 text-xs">
                  {skill.description}
                </span>
              </button>
              {compact ? <span className="mt-1 block">{originChip}</span> : null}
              {isPaused(row) ? (
                <StatusBadge
                  tone="neutral"
                  icon={Pause}
                  label={localize('com_skills_availability_paused')}
                  className="mt-1"
                />
              ) : null}
            </Cell>
            {compact ? null : <Cell label={localize('com_skills_col_origin')}>{originChip}</Cell>}
            <Cell label={localize('com_skills_reach_title')} className="text-text-primary text-sm">
              {directory.ready ? reachWords(localize, reach, directory) : '\u2013'}
            </Cell>
            {compact ? null : (
              <>
                <Cell
                  label={localize('com_skills_col_changed')}
                  className="text-text-secondary text-sm"
                >
                  {dayOf(entry?.updatedAt ?? skill.updatedAt, lang)}
                </Cell>
                <Cell
                  label={localize('com_skills_col_used', { days: USAGE_DAYS })}
                  className="text-text-primary text-sm tabular-nums"
                >
                  <span data-testid={`skill-used-${skill._id}`}>
                    {used === null ? '\u2013' : used}
                  </span>
                  <span className="sr-only"> {localize('com_skills_used_unit')}</span>
                </Cell>
              </>
            )}
            <Cell actions>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid={`skill-main-${skill._id}`}
                onClick={() => (editable ? onEdit(row) : onOpen(row))}
              >
                {editable ? localize('com_ui_edit') : localize('com_skills_open')}
              </Button>
              {editable ? (
                <RowMenu
                  subject={skill.name}
                  testId={`skill-menu-${skill._id}`}
                  items={[
                    {
                      id: 'delete',
                      icon: Trash2,
                      label: localize('com_skills_delete'),
                      destructive: true,
                      onSelect: () => onDelete(row),
                    },
                  ]}
                />
              ) : null}
            </Cell>
          </GridRow>
        );
      })}
    </Grid>
  );
}
