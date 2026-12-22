/** TENANT-ONLY. The components of the basic catalog a person fills in: CheckBox, TextField, ChoicePicker, DateTimeInput. */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Input, Textarea } from '@librechat/client';
import { inputOf, inputValue, resolveText } from 'librechat-data-provider';
import type { InputValue, SurfaceInput } from 'librechat-data-provider';
import type { NodeProps } from './context';
import { useSurface } from './context';
import { accessibleLabel } from './layout';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The input a component is, its value now and the way to change it. */
export function useInput({
  component,
  scope,
}: NodeProps): [SurfaceInput, InputValue, (value: InputValue) => void] {
  const { data, local, setInput } = useSurface();
  const input = inputOf(component, scope) as SurfaceInput;
  return [input, inputValue(input, data, local), (value) => setInput(input, value)];
}

export function CheckBox(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data, locked } = useSurface();
  const [, value, set] = useInput(props);
  const label = resolveText(component.label, data, scope);
  return (
    <label className="text-text-primary flex min-h-9 items-center gap-2 text-sm">
      <input
        type="checkbox"
        className="accent-status-info size-4 shrink-0"
        checked={value === true}
        disabled={locked}
        aria-label={label === '' ? accessibleLabel(component, data, scope) : undefined}
        onChange={(event) => set(event.target.checked)}
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </label>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label !== '' && (
        <label htmlFor={htmlFor} className="text-text-secondary text-xs">
          {label}
        </label>
      )}
      {children}
    </div>
  );
}

export function TextField(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data, locked } = useSurface();
  const [, value, set] = useInput(props);
  const id = useId();
  const label = resolveText(component.label, data, scope);
  const shared = {
    id,
    value: String(value),
    disabled: locked,
    maxLength: 2000,
    placeholder: resolveText(component.placeholder, data, scope) || undefined,
    'aria-label': label === '' ? accessibleLabel(component, data, scope) : undefined,
  };
  return (
    <Field label={label} htmlFor={id}>
      {component.variant === 'longText' ? (
        <Textarea {...shared} rows={3} onChange={(event) => set(event.target.value)} />
      ) : (
        <Input
          {...shared}
          type={component.variant === 'number' ? 'number' : 'text'}
          onChange={(event) => set(event.target.value)}
        />
      )}
    </Field>
  );
}

export function DateTimeInput(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data, locked } = useSurface();
  const [, value, set] = useInput(props);
  const id = useId();
  const label = resolveText(component.label, data, scope);
  let type = 'date';
  if (component.enableTime === true) {
    type = component.enableDate === true ? 'datetime-local' : 'time';
  }
  /** The native inputs take no zone and no seconds. */
  const cut = (iso: string): string | undefined => {
    if (iso === '') {
      return undefined;
    }
    return type === 'datetime-local' ? iso.slice(0, 16) : iso.slice(0, type === 'date' ? 10 : 5);
  };
  return (
    <Field label={label} htmlFor={id}>
      <Input
        id={id}
        type={type}
        value={cut(String(value)) ?? ''}
        min={cut(resolveText(component.min, data, scope))}
        max={cut(resolveText(component.max, data, scope))}
        disabled={locked}
        aria-label={label === '' ? accessibleLabel(component, data, scope) : undefined}
        onChange={(event) => set(event.target.value)}
      />
    </Field>
  );
}

export function ChoicePicker(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data, locked, idPrefix } = useSurface();
  const [input, value, set] = useInput(props);
  const localize = useLocalize();
  const selected = value as string[];
  const multiple = component.variant === 'multipleSelection';
  const chips = component.displayStyle === 'chips';
  const label = resolveText(component.label, data, scope);
  const options = component.options as Array<{ label: unknown; value: string }>;
  const choose = (option: string) => {
    if (!multiple) {
      set([option]);
      return;
    }
    set(
      selected.includes(option)
        ? selected.filter((held) => held !== option)
        : [...selected, option],
    );
  };
  return (
    <fieldset className="min-w-0" disabled={locked}>
      <legend className={cn('text-text-secondary mb-1 text-xs', label === '' && 'sr-only')}>
        {label || accessibleLabel(component, data, scope) || localize('com_ui_surface_choose')}
      </legend>
      <div className={cn('flex min-w-0 gap-1.5', chips ? 'flex-row flex-wrap' : 'flex-col')}>
        {options.map((option) => {
          const checked = selected.includes(option.value);
          return (
            <label
              key={option.value}
              className={cn(
                'text-text-primary flex min-w-0 cursor-pointer items-center gap-2',
                chips
                  ? 'border-border-medium has-[:focus-visible]:ring-ring-primary min-h-8 rounded-full border px-3 text-xs has-[:focus-visible]:ring-2'
                  : 'min-h-9 text-sm',
                chips && checked && 'border-status-info bg-status-info-subtle',
                locked && 'cursor-default',
              )}
            >
              <input
                type={multiple ? 'checkbox' : 'radio'}
                name={`${idPrefix}-${input.key}`}
                className={chips ? 'sr-only' : 'accent-status-info size-4 shrink-0'}
                checked={checked}
                onChange={() => choose(option.value)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {resolveText(option.label, data, scope)}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
