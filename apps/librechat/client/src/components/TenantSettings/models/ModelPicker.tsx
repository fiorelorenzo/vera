import { useId } from 'react';
import { ProviderIcon } from '@librechat/client';
import { resolveProviderId } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { modelGroups, providersOf } from './ops';
import type { ModelGroup } from './ops';

type Config = Record<string, any>;

const FOCUS =
  'peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-text-primary';

/** A choice drawn as a chip over a hidden radio: its label and its body. */
export const CHIP = 'relative flex';
export const CHIP_BODY = cn(
  'flex min-h-11 items-center gap-2 rounded-lg border bg-transparent px-3 py-1.5 text-sm',
  'hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-surface-tertiary',
  'motion-safe:transition-colors motion-safe:duration-150',
  FOCUS,
);

/**
 * Which model, picked from every model the providers serve and never typed: a radio group (arrow keys move the choice) of chips, the
 * models of each provider under that provider's name. A value no provider lists any more (a model removed behind it) stays visible as
 * its own chip, so it can be seen and replaced instead of vanishing. `groups` narrows what is offered (a service that only some
 * providers can serve); `clearLabel` adds a first chip that means "none" and calls `onClear` (a service switched off).
 */
export function ModelPicker({
  config,
  label,
  labelledBy,
  value,
  onChange,
  disabled,
  groups: offered,
  clearLabel,
  onClear,
}: {
  config: Config;
  /** The group's name for the screen reader; `labelledBy` points at a visible label instead. */
  label: string;
  labelledBy?: string;
  value: string | undefined;
  onChange: (ref: string) => void;
  disabled?: boolean;
  /** Only these models are offered, instead of every model of every provider. */
  groups?: readonly ModelGroup[];
  /** The words of the "none" chip; with `onClear` it is offered first and is the one checked while `value` is empty. */
  clearLabel?: string;
  onClear?: () => void;
}) {
  const t = useLocalize();
  const name = useId();
  const groups = offered ?? modelGroups(providersOf(config));
  const known = groups.some((group) => group.models.some((model) => model.ref === value));
  const several = groups.length > 1;
  const chip = (
    key: string,
    text: string,
    checked: boolean,
    pick: () => void,
    stale = false,
    providerId?: string,
    tip?: string,
  ) => (
    <label
      key={key}
      title={tip}
      className={cn(CHIP, disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}
    >
      <input
        type="radio"
        name={name}
        value={key}
        checked={checked}
        disabled={disabled}
        className="peer sr-only"
        onChange={pick}
      />
      <span
        className={cn(CHIP_BODY, stale ? 'border-status-warning-border' : 'border-border-light')}
      >
        {providerId ? (
          <span aria-hidden="true" className="inline-flex shrink-0">
            <ProviderIcon provider={resolveProviderId(providerId)} size={16} />
          </span>
        ) : null}
        <span className="break-words">{text}</span>
      </span>
    </label>
  );
  const none = value === undefined || value === '';
  return (
    <div
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className="flex flex-col gap-3"
    >
      {onClear && clearLabel ? (
        <div className="flex flex-wrap gap-2">{chip('', clearLabel, none, () => onClear())}</div>
      ) : null}
      {groups.map(({ provider, models }) => (
        <div key={String(provider.id)} className="flex flex-col gap-1.5">
          {several ? (
            <p className="text-text-secondary text-xs font-medium">{String(provider.label)}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {models.map((model) =>
              chip(
                model.ref,
                model.label,
                value === model.ref,
                () => onChange(model.ref),
                false,
                String(provider.id),
                model.id,
              ),
            )}
          </div>
        </div>
      ))}
      {!known && typeof value === 'string' && value !== '' ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_models_pick_unknown')}
          </p>
          <div className="flex flex-wrap gap-2">
            {chip(value, value, true, () => onChange(value), true)}
          </div>
        </div>
      ) : null}
    </div>
  );
}
