import { useId } from 'react';
import * as Ariakit from '@ariakit/react';
import { Check } from 'lucide-react';
import ProjectModelField, { fieldRowClasses } from '../Chat/Input/ModelChoice/ProjectModelField';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

export type ScheduleEffort = 'quick' | 'normal' | 'deep';

const EFFORTS: Array<[ScheduleEffort | '', TranslationKeys]> = [
  ['', 'com_ui_schedule_model_default'],
  ['quick', 'com_tenant_settings_jobs_effort_quick'],
  ['normal', 'com_tenant_settings_jobs_effort_normal'],
  ['deep', 'com_tenant_settings_jobs_effort_deep'],
];

/** TENANT-ONLY. The model and effort of one scheduled chat, over the installation's choice for scheduled chats. */
export default function ScheduleModelFields({
  model,
  effort,
  onModel,
  onEffort,
}: {
  model: string;
  effort: ScheduleEffort | '';
  onModel: (ref: string) => void;
  onEffort: (effort: ScheduleEffort | '') => void;
}) {
  const localize = useLocalize();
  const labelId = useId();
  const hintId = useId();
  return (
    <div className="space-y-3">
      <ProjectModelField
        value={model || null}
        onChange={(ref) => onModel(ref ?? '')}
        words={{
          label: localize('com_ui_schedule_model'),
          hint: localize('com_ui_schedule_model_hint'),
          none: localize('com_ui_schedule_model_default'),
        }}
      />
      <div className="space-y-2">
        <div>
          <div id={labelId} className="text-text-primary text-sm font-medium">
            {localize('com_tenant_settings_jobs_effort')}
          </div>
          <p id={hintId} className="text-text-secondary text-xs">
            {localize('com_ui_schedule_effort_hint')}
          </p>
        </div>
        <Ariakit.RadioProvider
          value={effort}
          setValue={(next) => onEffort(String(next) as ScheduleEffort | '')}
        >
          <Ariakit.RadioGroup
            aria-labelledby={labelId}
            aria-describedby={hintId}
            className="flex flex-col gap-1"
          >
            {EFFORTS.map(([level, words]) => (
              <Ariakit.Radio
                key={level}
                value={level}
                render={<button type="button" />}
                className={fieldRowClasses(effort === level)}
              >
                <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                  {localize(words)}
                </span>
                {effort === level && (
                  <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                )}
              </Ariakit.Radio>
            ))}
          </Ariakit.RadioGroup>
        </Ariakit.RadioProvider>
      </div>
    </div>
  );
}
