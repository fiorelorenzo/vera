import { useId } from 'react';

export type AccessOption<T extends string> = { value: T; label: string; disabled?: boolean };

/** Who may open it besides the people and roles listed: one choice of a few. */
export default function AccessChoice<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
  testId,
}: {
  label: string;
  value: T;
  options: AccessOption<T>[];
  disabled: boolean;
  onChange: (value: T) => void;
  testId: string;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="border-border-light border-t pt-2">
      {options.map((option) => (
        <label
          key={option.value}
          className="text-text-primary flex min-h-9 cursor-pointer items-center gap-2 text-sm max-md:min-h-11"
        >
          <input
            type="radio"
            name={name}
            className="accent-surface-submit focus-visible:ring-ring-primary size-4 focus-visible:ring-2 dark:scheme-dark"
            checked={value === option.value}
            disabled={disabled || option.disabled}
            onChange={() => onChange(option.value)}
            data-testid={`${testId}-${option.value}`}
          />
          {option.label}
        </label>
      ))}
    </div>
  );
}
