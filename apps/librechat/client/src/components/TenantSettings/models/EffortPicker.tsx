import { useId } from 'react';
import { peerDisabledInkClasses } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { CHIP, CHIP_BODY } from './ModelPicker';
import { cn } from '~/utils';

/** The effort levels of the tenant file, and the words for each; `normal` is the model's own default, which the file leaves unset. */
export const EFFORT_WORDS: Record<string, TranslationKeys> = {
  quick: 'com_tenant_settings_jobs_effort_quick',
  normal: 'com_tenant_settings_jobs_effort_normal',
  deep: 'com_tenant_settings_jobs_effort_deep',
};

/** How long a job's model thinks: the same chips as the model, under a visible name. */
export function EffortPicker({
  name,
  value,
  disabled,
  unsetLabel,
  labelledBy,
  onChange,
}: {
  /** The job's name, for the screen reader. */
  name: string;
  value: string | undefined;
  disabled?: boolean;
  /** Where leaving it unset means something else than the model's default: the words of that choice, offered beside `normal`. */
  unsetLabel?: string;
  /** A visible label outside the picker, which then draws none of its own. */
  labelledBy?: string;
  /** `undefined` for unset. */
  onChange: (effort: string | undefined) => void;
}) {
  const t = useLocalize();
  const group = useId();
  const label = useId();
  const nameId = useId();
  const unset = unsetLabel === undefined ? 'normal' : '';
  const choices: Array<[string, string]> = [
    ...(unsetLabel === undefined ? [] : [['', unsetLabel] as [string, string]]),
    ...Object.entries(EFFORT_WORDS).map(([level, words]): [string, string] => [level, t(words)]),
  ];
  return (
    <div className="flex flex-col gap-1.5">
      {labelledBy === undefined ? (
        <>
          <p id={label} className="text-text-secondary text-xs font-medium">
            {t('com_tenant_settings_jobs_effort')}
          </p>
          <span id={nameId} className="sr-only">
            {name}
          </span>
        </>
      ) : null}
      <div
        role="radiogroup"
        aria-labelledby={labelledBy ?? `${label} ${nameId}`}
        className="flex flex-wrap gap-2"
      >
        {choices.map(([level, words]) => (
          <label
            key={level}
            className={cn(CHIP, disabled ? 'cursor-not-allowed' : 'cursor-pointer')}
          >
            <input
              type="radio"
              name={group}
              value={level}
              checked={(value ?? unset) === level}
              disabled={disabled}
              className="peer sr-only"
              onChange={() => onChange(level === unset ? undefined : level)}
            />
            <span className={cn(CHIP_BODY, 'border-border-light', peerDisabledInkClasses)}>
              {words}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
