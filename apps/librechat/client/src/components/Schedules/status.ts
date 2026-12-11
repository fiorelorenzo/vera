import { Clock } from 'lucide-react';
import type { ScheduleRunStatus, ScheduleDisabledReason } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';

/**
 * How a run's outcome is told (2026-12-01, the status icon row): colour, icon and one word, from the shared vocabulary. A run that is still
 * generating is `busy`, so the badge draws the V mark where the icon would be. A run waiting for an approval is a clock in the warning colour,
 * because a person has to act; an interrupted or skipped one is the quiet stop, since nothing broke.
 */
export type RunLook = Look & { label: TranslationKeys; busy?: boolean };

export const RUN_LOOK: Record<ScheduleRunStatus, RunLook> = {
  success: { ...LOOK.done, label: 'com_ui_schedule_run_success' },
  error: { ...LOOK.failed, label: 'com_ui_schedule_run_failed' },
  interrupted: { ...LOOK.stopped, label: 'com_ui_schedule_run_interrupted' },
  requires_action: { tone: 'warning', icon: Clock, label: 'com_ui_schedule_needs_approval' },
  started: { ...LOOK.waiting, label: 'com_ui_schedule_run_started', busy: true },
  skipped_overlap: { ...LOOK.stopped, label: 'com_ui_schedule_run_skipped' },
  skipped_balance: { ...LOOK.stopped, label: 'com_ui_schedule_run_skipped' },
};

/** Why a schedule switched itself off: the attention triangle in the warning colour, with the reason in words. */
export const DISABLED_LOOK: Look = LOOK.attention;

export const DISABLED_REASON_LABELS: Record<ScheduleDisabledReason, TranslationKeys> = {
  mcp_reauth_required: 'com_ui_schedule_disabled_mcp_reauth',
  mcp_configuration_missing: 'com_ui_schedule_disabled_mcp_configuration',
  mcp_permission_denied: 'com_ui_schedule_disabled_mcp_permission',
  too_many_failures: 'com_ui_schedule_disabled_too_many_failures',
  agent_deleted: 'com_ui_schedule_disabled_agent_deleted',
  invalid_schedule: 'com_ui_schedule_disabled_invalid',
  permission_revoked: 'com_ui_schedule_disabled_permission_revoked',
  insufficient_balance: 'com_ui_schedule_disabled_insufficient_balance',
  project_deleted: 'com_ui_schedule_disabled_project_deleted',
  project_required: 'com_ui_schedule_disabled_project_required',
};
