import { useId, useState } from 'react';
import type { ComponentProps } from 'react';
import { Checklist } from '../ui';
import type { PickOption } from '../ui';
import { scopeComplete, scopeList, scopeOf } from './ops';
import type { Scope } from './ops';
import { useLocalize } from '~/hooks';

/**
 * Which voices (or connectors) a role reaches: a choice between "Everything" and "Only these", and under the second a tick list.
 * Fully controlled by a `Scope`; a choice that cannot be stored yet ("only these" with nothing ticked) is drawn with its problem
 * and is never turned into "everything" behind the person's back.
 */
export function ScopePicker({
  legend,
  help,
  note,
  options,
  value,
  onChange,
  disabled,
  empty,
}: {
  legend: string;
  help?: string;
  note?: string;
  options: PickOption[];
  value: Scope;
  onChange: (next: Scope) => void;
  disabled?: boolean;
  empty: string;
}) {
  const t = useLocalize();
  const name = useId();
  const choices: Array<{ mode: Scope['mode']; label: string }> = [
    { mode: 'all', label: t('com_tenant_settings_people_scope_all') },
    { mode: 'only', label: t('com_tenant_settings_people_scope_only') },
  ];
  return (
    <div className="py-3">
      <fieldset disabled={disabled}>
        <legend className="text-text-primary text-sm font-medium">{legend}</legend>
        {help ? <p className="text-text-secondary mt-0.5 text-xs">{help}</p> : null}
        <div className="mt-1 flex flex-wrap gap-x-6">
          {choices.map((choice) => (
            <label
              key={choice.mode}
              className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm"
            >
              <input
                type="radio"
                name={name}
                className="h-5 w-5 shrink-0"
                checked={value.mode === choice.mode}
                onChange={() =>
                  onChange(
                    choice.mode === 'all'
                      ? { mode: 'all', ids: [] }
                      : { mode: 'only', ids: value.ids },
                  )
                }
              />
              {choice.label}
            </label>
          ))}
        </div>
      </fieldset>
      {value.mode === 'only' ? (
        <div className="border-border-light ml-1 border-l pl-4 [&_legend]:sr-only">
          <Checklist
            legend={legend}
            options={options}
            value={value.ids}
            onChange={(ids) => onChange({ mode: 'only', ids })}
            disabled={disabled}
            empty={empty}
          />
          {scopeComplete(value) ? null : (
            <p role="status" className="text-text-secondary pb-2 text-xs">
              {t('com_tenant_settings_people_scope_pick_any')}
            </p>
          )}
        </div>
      ) : null}
      {note ? <p className="text-text-secondary mt-1 text-xs">{note}</p> : null}
    </div>
  );
}

/**
 * A `ScopePicker` over a stored list. Everything the person ticks is stored at once; "only these" with nothing ticked is held
 * here (the schema refuses an empty list) until they tick one or go back to "Everything".
 */
export function StoredScope({
  list,
  onList,
  ...rest
}: {
  list: unknown;
  onList: (next: string[]) => void;
} & Omit<ComponentProps<typeof ScopePicker>, 'value' | 'onChange'>) {
  const [emptyOnly, setEmptyOnly] = useState(false);
  const stored = scopeOf(list);
  const value: Scope = emptyOnly ? { mode: 'only', ids: [] } : stored;
  return (
    <ScopePicker
      {...rest}
      value={value}
      onChange={(next) => {
        if (!scopeComplete(next)) {
          setEmptyOnly(true);
          return;
        }
        setEmptyOnly(false);
        onList(scopeList(next));
      }}
    />
  );
}
