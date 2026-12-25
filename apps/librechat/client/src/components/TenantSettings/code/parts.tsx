import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button, Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { SELECT, SettingRow } from '../ui';

/** One row of the area: its words, its control and, under it, where the value comes from. */
export function Row({
  label,
  help,
  source,
  problem,
  note,
  children,
}: {
  label: string;
  help?: string;
  source: string;
  problem?: string | null;
  /** A warning about a value that is fine to write: said, and not as an error. */
  note?: string | null;
  children: ReactNode | ((labelId: string) => ReactNode);
}) {
  const labelId = useId();
  return (
    <SettingRow label={label} labelId={labelId} help={help} problem={problem}>
      <div className="flex flex-col items-start gap-1 md:items-end">
        {typeof children === 'function' ? children(labelId) : children}
        <span className="text-text-secondary text-xs">{source}</span>
        {note ? (
          <p role="status" className="text-status-warning mt-0.5 text-xs md:text-right">
            {note}
          </p>
        ) : null}
      </div>
    </SettingRow>
  );
}

export function Pick({
  labelId,
  value,
  options,
  onChange,
  disabled,
}: {
  labelId: string;
  value: string;
  options: { value: string; label: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <select
      aria-labelledby={labelId}
      className={SELECT}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export function SwitchRow({
  label,
  help,
  source,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  help?: string;
  source: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <Row label={label} help={help} source={source}>
      {(labelId) => (
        <Switch
          aria-labelledby={labelId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
        />
      )}
    </Row>
  );
}

/** A short list as chips, each removable, and "+ Add" which opens its fields under them. */
export function Chips({
  items,
  onRemove,
  onAdd,
  fields,
  disabled,
}: {
  items: { key: string; text: string; fixed?: boolean }[];
  onRemove: (index: number) => void;
  /** Takes what was typed, one text per field; the first is required. */
  onAdd: (typed: string[]) => void;
  fields: string[];
  disabled?: boolean;
}) {
  const localize = useLocalize();
  const [typed, setTyped] = useState<string[] | null>(null);
  /** Read by the blur that taking the form away may fire, so what was added is not added twice. */
  const open = useRef(false);
  /** Adds what is typed, when its first field says something, and closes the fields. */
  const commit = () => {
    if (!open.current || typed === null) {
      return;
    }
    open.current = false;
    const values = typed.map((text) => text.trim());
    if (values[0]) {
      onAdd(values);
    }
    setTyped(null);
  };
  return (
    <>
      <ul className="flex flex-wrap items-center gap-1.5 md:justify-end">
        {items.map((item, index) => (
          <li
            key={item.key}
            className="bg-surface-tertiary flex min-h-8 items-center gap-1 rounded-full px-3 text-xs break-all"
          >
            {item.text}
            {disabled || item.fixed ? null : (
              <button
                type="button"
                className="hover:bg-surface-hover -mr-2 flex h-8 w-8 shrink-0 items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2"
                aria-label={localize('com_tenant_settings_code_remove', { name: item.text })}
                onClick={() => onRemove(index)}
              >
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </li>
        ))}
        {disabled || typed !== null ? null : (
          <li>
            <button
              type="button"
              className="border-border-medium hover:bg-surface-hover min-h-11 rounded-full border border-dashed px-3 text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => {
                open.current = true;
                setTyped(fields.map(() => ''));
              }}
            >
              + {localize('com_tenant_settings_code_add')}
            </button>
          </li>
        )}
      </ul>
      {typed === null ? null : (
        <form
          className="flex w-full flex-wrap justify-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            commit();
          }}
          /* What is half typed is kept: leaving the fields, for Save or another area, adds it and the save bar counts it. */
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget) && typed[0].trim()) {
              commit();
            }
          }}
        >
          {fields.map((field, index) => (
            <input
              key={field}
              aria-label={field}
              placeholder={field}
              className={cn(SELECT, 'min-w-0 flex-1 basis-40')}
              value={typed[index]}
              onChange={(event) =>
                setTyped(typed.map((text, i) => (i === index ? event.target.value : text)))
              }
            />
          ))}
          <Button type="submit" variant="outline" className="min-h-11">
            {localize('com_tenant_settings_code_add')}
          </Button>
        </form>
      )}
    </>
  );
}

/** A value typed as text: what is typed stays on screen, whatever it reads as, with why a run would refuse it under it. */
export function TypedRow({
  label,
  help,
  note,
  value,
  stored,
  parse,
  format = (held) => (held === undefined ? '' : String(held)),
  valid,
  problem,
  placeholder,
  source,
  disabled,
  inputMode = 'decimal',
  onChange,
}: {
  label: string;
  help?: string;
  /** What is to be said of a value that is fine to write. */
  note?: string | null;
  value: unknown;
  /** What the file holds now, so only what this person changed is said to be unsaved. */
  stored: unknown;
  parse: (text: string) => unknown;
  format?: (value: unknown) => string;
  valid: (value: unknown) => boolean;
  problem: string;
  placeholder: string;
  source: string;
  disabled?: boolean;
  inputMode?: 'decimal' | 'numeric' | 'url' | 'text';
  onChange: (value: unknown) => void;
}) {
  const localize = useLocalize();
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed !== null && parse(typed) === value ? typed : format(value);
  const wrong = !valid(value) && value !== stored;
  return (
    <Row
      label={label}
      help={help}
      problem={wrong ? problem : null}
      note={wrong ? null : note}
      source={wrong ? localize('com_tenant_settings_code_source_unsaved') : source}
    >
      {(labelId) => (
        <input
          aria-labelledby={labelId}
          aria-invalid={wrong}
          className={cn(SELECT, wrong && 'border-status-error')}
          inputMode={inputMode}
          placeholder={placeholder}
          value={text}
          disabled={disabled}
          onChange={(event) => {
            setTyped(event.target.value);
            onChange(parse(event.target.value));
          }}
        />
      )}
    </Row>
  );
}
