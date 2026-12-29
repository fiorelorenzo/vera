import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Trans, useTranslation } from 'react-i18next';
import { Folder, History, Pencil, Play, ShieldCheck, Trash2 } from 'lucide-react';
import { Label, OGDialog, OGDialogTemplate, StatusBadge, Switch } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import { Cell, GridRow } from '~/components/TenantSettings/models/Grid';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { useAgentsMapContext } from '~/Providers';
import { useClockFormat, useLocalize, useWeekStart } from '~/hooks';
import { getMessageTimestamp } from '~/utils';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import Consent from './Consent';
import { describeCadence, formatRunInstant } from './cadence';
import { agentRecoveryPath, scheduleDisabledMCPLabel } from './errors';
import { useGetStartupConfig } from '~/data-provider';
import { isOwnAgentId } from '~/utils/ownAgents';
import { DISABLED_LOOK, DISABLED_REASON_LABELS, RUN_LOOK } from './status';
import useScheduleActions from './useScheduleActions';

/** The next run as a time in the schedule's own zone, with how far away it is beside it; nothing for a schedule that is off. */
export function useNextRun(schedule: TSchedule): { absolute: string; relative: string } | null {
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  return useMemo(() => {
    if (!schedule.enabled || schedule.nextRunAt == null) {
      return null;
    }
    const stamp = getMessageTimestamp(schedule.nextRunAt, i18n.language, hour12);
    if (!stamp) {
      return null;
    }
    return {
      absolute: formatRunInstant(
        new Date(schedule.nextRunAt),
        schedule.timezone,
        i18n.language,
        hour12,
      ),
      relative: stamp.relative,
    };
  }, [schedule.enabled, schedule.nextRunAt, schedule.timezone, i18n.language, hour12]);
}

/**
 * One scheduled chat as a row of the page's table (2026-12-01, scheduled chats): its name, voice, cadence, next run as a time, last outcome as a
 * badge, and the switch as the row's one action, with the rest (the runs, run now, edit, delete) in the three-dot menu, Elimina in red and asked
 * about in a dialog first. From 768px the cells are columns under the header; below, a card whose cells name their column.
 */
export default function ScheduleRow({
  schedule,
  projectName,
  consentEnabled = false,
  onEdit,
  onOpenRuns,
}: {
  schedule: TSchedule;
  projectName?: string | null;
  /** The deployment lets schedules hold an MCP consent; a schedule that already holds one can always be inspected. */
  consentEnabled?: boolean;
  onEdit: (schedule: TSchedule) => void;
  onOpenRuns: (schedule: TSchedule) => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const weekStartsOn = useWeekStart();
  const agentsMap = useAgentsMapContext();
  const { data: startupConfig } = useGetStartupConfig();
  /* TENANT-ONLY: the head skips a schedule on an agent of one's own while the installation has those off. */
  const skipped =
    startupConfig != null && startupConfig.ownAgents !== true && isOwnAgentId(schedule.agent_id);
  const actions = useScheduleActions(schedule);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const consentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const canInspectConsent = consentEnabled || schedule.hasMCPConsent === true;
  const next = useNextRun(schedule);

  /* An agent the loaded map does not hold is named in words, never by its id; nothing is claimed while it loads. */
  const gone =
    schedule.disabledReason === 'agent_deleted' || isOwnAgentId(schedule.agent_id)
      ? 'com_ui_schedule_voice_deleted'
      : 'com_ui_schedule_voice_unavailable';
  const voice = agentsMap == null ? '' : agentsMap[schedule.agent_id]?.name || localize(gone);
  const lastRun = schedule.lastRun != null ? RUN_LOOK[schedule.lastRun.status] : null;
  const disabledLabel =
    schedule.disabledReason != null
      ? (scheduleDisabledMCPLabel(schedule.disabledReason, actions.mcpOutcomes) ??
        DISABLED_REASON_LABELS[schedule.disabledReason])
      : null;
  const unseen = schedule.unseenRuns ?? 0;

  const menuItems = [
    {
      id: 'runs',
      label: localize('com_ui_schedule_runs_open'),
      icon: History,
      onSelect: () => onOpenRuns(schedule),
    },
    ...(canInspectConsent
      ? [
          {
            id: 'consent',
            label: localize('com_ui_schedule_consent_title'),
            icon: ShieldCheck,
            onSelect: () => setConsentOpen(true),
          },
        ]
      : []),
    ...(actions.canWrite
      ? [
          {
            id: 'run',
            label: localize('com_ui_schedule_run_now'),
            icon: Play,
            onSelect: actions.runNow,
            disabled: actions.running,
          },
          {
            id: 'edit',
            label: localize('com_ui_edit'),
            icon: Pencil,
            onSelect: () => onEdit(schedule),
          },
          {
            id: 'delete',
            label: localize('com_ui_delete'),
            icon: Trash2,
            destructive: true,
            onSelect: () => setDeleteOpen(true),
          },
        ]
      : []),
  ];

  return (
    <GridRow
      columns="schedules"
      testId={`schedule-row-${schedule.id}`}
      state={schedule.enabled ? 'on' : 'off'}
      panel={
        actions.mcpOutcomes.length > 0 ? (
          <ScheduleMCPRecovery
            outcomes={actions.mcpOutcomes}
            fallbackAgentId={schedule.agent_id}
            agentNames={{ [schedule.agent_id]: voice }}
            onOpenAgent={(ownerId) =>
              navigate(agentRecoveryPath(ownerId, agentsMap?.[ownerId]?.notOffered))
            }
          />
        ) : undefined
      }
    >
      <Cell label={localize('com_ui_name')}>
        <span
          id={`schedule-name-${schedule.id}`}
          className="text-text-primary block text-sm font-semibold break-words"
        >
          {schedule.name}
        </span>
        {projectName ? (
          <span
            className="text-text-secondary mt-0.5 flex items-center gap-1 text-xs"
            title={projectName}
          >
            <Folder className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{projectName}</span>
          </span>
        ) : null}
      </Cell>
      <Cell label={localize('com_ui_schedule_voice')}>
        <span className="text-text-primary block text-sm break-words">{voice}</span>
      </Cell>
      <Cell label={localize('com_ui_schedule_when')}>
        <span className="text-text-primary block text-sm">
          {describeCadence(schedule.cadence, localize, i18n.language, hour12, weekStartsOn)}
        </span>
      </Cell>
      <Cell label={localize('com_ui_schedule_next')}>
        {next != null ? (
          <span className="text-text-primary block text-sm">
            {next.absolute}
            <span className="text-text-secondary block text-xs">{next.relative}</span>
          </span>
        ) : (
          <span className="text-text-secondary block text-sm">
            {localize('com_ui_schedule_next_none')}
          </span>
        )}
      </Cell>
      <Cell label={localize('com_ui_schedule_last_outcome')}>
        <div className="flex flex-col items-start gap-1.5">
          {lastRun != null ? (
            <button
              type="button"
              data-testid={`schedule-outcome-${schedule.id}`}
              aria-label={localize('com_ui_schedule_outcome_open', {
                name: schedule.name,
                outcome: localize(lastRun.label),
              })}
              onClick={() => onOpenRuns(schedule)}
              className="focus-visible:ring-text-primary flex min-h-11 items-center gap-2 rounded focus-visible:ring-2 focus-visible:outline-none md:min-h-0"
            >
              <StatusBadge
                tone={lastRun.tone}
                icon={lastRun.icon}
                busy={lastRun.busy}
                label={localize(lastRun.label)}
              />
              {unseen > 0 ? (
                <span
                  data-testid={`schedule-unseen-${schedule.id}`}
                  className="text-status-info inline-flex items-center gap-1 text-xs font-semibold"
                >
                  <span aria-hidden="true" className="bg-status-info size-2 rounded-full" />
                  {localize('com_ui_schedule_unseen', { count: unseen })}
                </span>
              ) : null}
            </button>
          ) : (
            <span className="text-text-secondary text-sm">
              {localize('com_ui_schedule_never_run')}
            </span>
          )}
          {skipped ? (
            <span className="text-status-warning text-xs">
              {localize('com_ui_schedule_own_agents_off')}
            </span>
          ) : null}
          {disabledLabel != null ? (
            <StatusBadge
              {...DISABLED_LOOK}
              label={localize(disabledLabel)}
              className="h-auto min-h-[22px] py-0.5 whitespace-normal"
            />
          ) : null}
        </div>
      </Cell>
      <Cell
        label={localize('com_ui_schedule_enabled')}
        actions
        layout="row"
        className="md:items-end"
      >
        {actions.canWrite ? (
          <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
            <Switch
              checked={schedule.enabled}
              onCheckedChange={actions.setEnabled}
              disabled={actions.toggling}
              aria-label={`${localize('com_ui_schedule_enabled')}: ${schedule.name}`}
            />
          </label>
        ) : null}
        <RowMenu
          subject={schedule.name}
          items={menuItems}
          testId={`schedule-menu-${schedule.id}`}
        />
      </Cell>
      {consentOpen && (
        <Consent
          canConfirm={actions.canWrite}
          id={schedule.id}
          name={schedule.name}
          onOpenChange={setConsentOpen}
          triggerRef={consentTriggerRef}
        />
      )}
      <OGDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_schedule_delete')}
          className="w-11/12 max-w-lg"
          main={
            <Label className="text-left text-sm font-medium">
              <Trans
                i18nKey="com_ui_delete_confirm_strong"
                values={{ title: schedule.name }}
                components={{ strong: <strong /> }}
              />
            </Label>
          }
          selection={{
            selectHandler: () => actions.confirmDelete(() => setDeleteOpen(false)),
            selectClasses:
              'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
    </GridRow>
  );
}
