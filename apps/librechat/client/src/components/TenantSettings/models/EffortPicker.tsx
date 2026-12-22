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
  onChange,
}: {
  /** The job's name, for the screen reader. */
  name: string;
  value: string | undefined;
  disabled?: boolean;
  /** `undefined` for the model's default. */
  onChange: (effort: string | undefined) => void;
}) {
  const t = useLocalize();
  const group = useId();
  const label = useId();
  const nameId = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <p id={label} className="text-text-secondary text-xs font-medium">
        {t('com_tenant_settings_jobs_effort')}
      </p>
      <span id={nameId} className="sr-only">
        {name}
      </span>
      <div
        role="radiogroup"
        aria-labelledby={`${label} ${nameId}`}
        className="flex flex-wrap gap-2"
      >
        {Object.entries(EFFORT_WORDS).map(([level, words]) => (
          <label
            key={level}
            className={cn(CHIP, disabled ? 'cursor-not-allowed' : 'cursor-pointer')}
          >
            <input
              type="radio"
              name={group}
              value={level}
              checked={(value ?? 'normal') === level}
              disabled={disabled}
              className="peer sr-only"
              onChange={() => onChange(level === 'normal' ? undefined : level)}
            />
            <span className={cn(CHIP_BODY, 'border-border-light', peerDisabledInkClasses)}>
              {t(words)}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
