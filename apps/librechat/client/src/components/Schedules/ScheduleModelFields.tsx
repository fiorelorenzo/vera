import { useId, useMemo } from 'react';
import { ControlCombobox } from '@librechat/client';
import { baseRefOf, resolveVoiceModel, selectedRefOf } from '../Chat/Input/ModelChoice/modelChoice';
import { useModelGroups } from '../Chat/Input/ModelChoice/useModelChoice';
import { EffortPicker } from '../TenantSettings/models/EffortPicker';
import { useGetAgentByIdQuery, useGetStartupConfig } from '~/data-provider';
import { SettingRow } from '~/components/TenantSettings/ui';
import { useLocalize } from '~/hooks';

export type ScheduleEffort = 'quick' | 'normal' | 'deep';

/** The picker's value for "no choice of its own". */
const DEFAULT = 'default';

/** TENANT-ONLY. The model and effort of one scheduled chat, over the installation's choice for scheduled chats. */
export default function ScheduleModelFields({
  agentId,
  model,
  effort,
  onModel,
  onEffort,
}: {
  agentId: string;
  model: string;
  effort: ScheduleEffort | '';
  onModel: (ref: string) => void;
  onEffort: (effort: ScheduleEffort | '') => void;
}) {
  const localize = useLocalize();
  const effortLabel = useId();
  const { data: startupConfig } = useGetStartupConfig();
  const { choices, groups } = useModelGroups();
  const { data: agent } = useGetAgentByIdQuery(agentId, undefined, { localize: false });

  const none = localize('com_ui_schedule_model_default');
  const items = useMemo(
    () => [
      { value: DEFAULT, label: none },
      ...groups.flatMap((group) =>
        group.models.map((choice) => ({
          value: choice.ref,
          label: groups.length > 1 ? `${choice.label} · ${choice.groupLabel}` : choice.label,
        })),
      ),
    ],
    [groups, none],
  );
  const selected = model ? (selectedRefOf(choices, model) ?? model) : DEFAULT;

  /** What a run of this schedule would be on: its own model, else the one for scheduled chats, else its voice's. */
  const job = startupConfig?.scheduleModels;
  const running = model
    ? baseRefOf(model)
    : (job?.model ?? resolveVoiceModel(choices, agent, startupConfig?.modelLabels)?.ref);
  const hasEffort = running != null && job?.effort.includes(running) === true;

  return (
    <>
      {groups.length > 0 ? (
        <SettingRow
          label={localize('com_ui_schedule_model')}
          htmlFor="schedule-model"
          help={localize('com_ui_schedule_model_hint')}
        >
          <ControlCombobox
            selectedValue={selected}
            displayValue={items.find((item) => item.value === selected)?.label ?? model}
            searchPlaceholder={localize('com_ui_schedule_search_model')}
            setValue={(next) => onModel(next === DEFAULT ? '' : next)}
            items={items}
            ariaLabel={localize('com_ui_schedule_model')}
            selectId="schedule-model"
            isCollapsed={false}
            showCarat={true}
            placement="bottom-start"
            // The panel is a modal, which traps focus: a popover portaled to the body cannot be used.
            portal={false}
            matchTriggerWidth={true}
            variant="field"
          />
        </SettingRow>
      ) : null}
      {hasEffort ? (
        <SettingRow
          label={localize('com_tenant_settings_jobs_effort')}
          labelId={effortLabel}
          help={localize('com_ui_schedule_effort_hint')}
        >
          <EffortPicker
            name={localize('com_tenant_settings_jobs_effort')}
            labelledBy={effortLabel}
            value={effort || undefined}
            unsetLabel={none}
            onChange={(next) => onEffort((next ?? '') as ScheduleEffort | '')}
          />
        </SettingRow>
      ) : null}
    </>
  );
}
