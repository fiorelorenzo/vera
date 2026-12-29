import { useCallback, useState } from 'react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useToastContext } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import {
  useDeleteScheduleMutation,
  useUpdateScheduleMutation,
  useRunScheduleNowMutation,
} from '~/data-provider';
import {
  scheduleMCPErrorMessage,
  scheduleMCPErrorOutcomes,
  scheduleLastRunKey,
  scheduleMCPCardOutcomes,
} from './errors';
import type { ImmediateScheduleMCPFailure } from './errors';
import { useLocalize, useHasAccess } from '~/hooks';

/**
 * What a person does to one schedule from the page: switch it on or off, run it now, delete it. Each hits a CREATE-gated route, so a viewer with USE
 * only gets `canWrite: false` and the page draws no control that would answer 403.
 *
 * Re-enabling re-validates the schedule's EFFECTIVE state (its stored voice, its cadence against the current floor, its project against the current
 * policy), so the switch is a real place to meet a 400; a failure names why and keeps the connector recovery the row shows until the poll reports a
 * different run.
 */
export default function useScheduleActions(schedule: TSchedule) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const canWrite = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const lastRunKey = scheduleLastRunKey(schedule);
  const [immediate, setImmediate] = useState<ImmediateScheduleMCPFailure | null>(null);
  const mcpOutcomes = scheduleMCPCardOutcomes(schedule, immediate);

  const update = useUpdateScheduleMutation({
    onError: (error, variables) => {
      const outcomes = scheduleMCPErrorOutcomes(error);
      setImmediate(outcomes.length > 0 ? { outcomes, lastRunKey } : null);
      const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
      const blockedEnable = status === 400 && variables.payload.enabled === true;
      showToast({
        message:
          scheduleMCPErrorMessage(error, localize) ??
          localize(blockedEnable ? 'com_ui_schedule_enable_blocked' : 'com_toast_error'),
        status: 'error',
      });
    },
  });
  const remove = useDeleteScheduleMutation();
  const run = useRunScheduleNowMutation();

  const setEnabled = useCallback(
    (enabled: boolean) => {
      setImmediate(null);
      update.mutate({ id: schedule.id, payload: { enabled } });
    },
    [schedule.id, update],
  );

  const runNow = useCallback(() => {
    setImmediate(null);
    run.mutate(schedule.id, {
      onSuccess: () =>
        showToast({ message: localize('com_ui_schedule_run_now_started'), status: 'success' }),
      onError: (error) => {
        const outcomes = scheduleMCPErrorOutcomes(error);
        setImmediate(outcomes.length > 0 ? { outcomes, lastRunKey } : null);
        /* TENANT-ONLY */
        const off =
          (error as { response?: { data?: { skipped?: string } } } | undefined)?.response?.data
            ?.skipped === 'own_agents_off';
        showToast({
          message: off
            ? localize('com_ui_schedule_own_agents_off')
            : (scheduleMCPErrorMessage(error, localize) ?? localize('com_toast_error')),
          status: 'error',
        });
      },
    });
  }, [schedule.id, run, showToast, localize, lastRunKey]);

  const confirmDelete = useCallback(
    (onDone: () => void) => {
      remove.mutate(schedule.id, {
        onSuccess: () => {
          showToast({ message: localize('com_ui_deleted'), status: 'success' });
          onDone();
        },
        onError: () => showToast({ message: localize('com_toast_error'), status: 'error' }),
      });
    },
    [schedule.id, remove, showToast, localize],
  );

  return {
    canWrite,
    mcpOutcomes,
    setEnabled,
    toggling: update.isLoading,
    runNow,
    running: run.isLoading,
    confirmDelete,
    deleting: remove.isLoading,
  };
}
