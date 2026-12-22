import { Fragment, useId } from 'react';
import * as Ariakit from '@ariakit/react';
import { Check, RotateCcw } from 'lucide-react';
import {
  ModelAlsoOn,
  ModelGroupHeadingContent,
  ModelRowContent,
  groupHeadingClasses,
} from './ModelChoiceParts';
import { missingPlan, selectedRefOf } from './modelChoice';
import { useModelGroups } from './useModelChoice';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The radio group's value while the stored ref marks no row (an old ref several groups hold, or an account no longer offered). */
const NO_ROW = '\u0000none';

export const fieldRowClasses = (selected: boolean) =>
  cn(
    'flex w-full cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 min-h-11 text-left',
    'outline-none motion-safe:transition-colors motion-safe:duration-theme-fast',
    'hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring-primary',
    selected ? 'border-border-heavy bg-surface-active-alt' : 'border-border-light',
  );

/**
 * TENANT-ONLY. The project's default model as a field of the project's settings: the same list as the
 * composer's chip, drawn inline as a radio group (a dialog is no place for a second floating layer). `value` is a
 * `<provider id>/<model id>` reference or null for "the voice's own model"; the owner of the form decides when it is saved.
 * Renders nothing when the person may pick only the voice's own model.
 */
export default function ProjectModelField({
  value,
  onChange,
  disabled = false,
  words,
}: {
  value: string | null;
  onChange: (ref: string | null) => void;
  disabled?: boolean;
  /** For a field that is not the project's: its label, its hint and what no choice reads as. */
  words?: { label: string; hint: string; none: string };
}) {
  const localize = useLocalize();
  const labelId = useId();
  const hintId = useId();
  const { choices, groups, rawGroups } = useModelGroups();
  const selectedRef = selectedRefOf(choices, value);
  const needsPlan = value == null ? null : missingPlan({ groups: rawGroups, choices, ref: value });

  if (groups.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2" data-testid="project-model-field">
      <div>
        <div id={labelId} className="text-text-primary text-sm font-medium">
          {words?.label ?? localize('com_ui_model_override_project_label')}
        </div>
        <p id={hintId} className="text-text-secondary text-xs">
          {words?.hint ?? localize('com_ui_model_override_project_hint')}
        </p>
      </div>
      <Ariakit.RadioProvider
        value={value == null ? '' : (selectedRef ?? NO_ROW)}
        setValue={(next) => onChange(String(next) || null)}
      >
        <Ariakit.RadioGroup
          aria-labelledby={labelId}
          aria-describedby={hintId}
          className="flex max-h-64 flex-col gap-1 overflow-y-auto"
        >
          <Ariakit.Radio
            value=""
            disabled={disabled}
            render={<button type="button" />}
            className={fieldRowClasses(value == null)}
          >
            <RotateCcw className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
              {words?.none ?? localize('com_ui_model_override_use_voice')}
            </span>
            {value == null && (
              <>
                <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                <span className="sr-only">{localize('com_ui_model_override_selected')}</span>
              </>
            )}
          </Ariakit.Radio>
          {groups.map((group) => (
            <div key={group.id} role="presentation" className="flex flex-col gap-1">
              <div className={groupHeadingClasses}>
                <ModelGroupHeadingContent group={group} />
              </div>
              {group.models.map((model) => (
                <Fragment key={model.ref}>
                  <Ariakit.Radio
                    value={model.ref}
                    disabled={disabled}
                    render={<button type="button" />}
                    className={fieldRowClasses(model.ref === selectedRef)}
                  >
                    <ModelRowContent
                      model={model}
                      selected={model.ref === selectedRef}
                      selectedLabel={localize('com_ui_model_override_selected')}
                    />
                  </Ariakit.Radio>
                  {model.ref === selectedRef && <ModelAlsoOn model={model} className="pl-10" />}
                </Fragment>
              ))}
            </div>
          ))}
        </Ariakit.RadioGroup>
      </Ariakit.RadioProvider>
      {needsPlan != null && (
        <p role="status" className="text-status-warning text-xs font-medium">
          {localize('com_ui_model_choice_needs_account', {
            plan: localize(
              needsPlan === 'codex'
                ? 'com_tenant_settings_models_service_codex'
                : 'com_tenant_settings_models_service_claude',
            ),
          })}
        </p>
      )}
    </div>
  );
}
