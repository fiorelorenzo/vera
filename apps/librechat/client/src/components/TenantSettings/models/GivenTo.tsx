import type { ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import type { Grant } from '../accounts/types';
import { Callout, Checklist } from '../ui';
import type { PickOption } from '../ui';
import { grantWords } from './grants';
import { useHolderName } from './uses';

/**
 * The signature of the merged Models area (LOR-725): who has a thing, said the same way on an account, a model and a coding agent. A
 * chip list in the row (`GivenChips`) and, under it when the row is opened, one panel to change it (`GivenPanel`): a tick list of the
 * people or roles that can be given it. Nothing narrows an "everyone" thing, and a thing nobody has is drawn amber with its words, never
 * only its colour, because a person given nothing is the safe state and still one the administrator has to see.
 */

/** What an empty list says: nobody (amber), everyone (nothing narrows it), or a sentence of its own (a neutral note). */
export type GivenEmpty = 'nobody' | 'everyone' | { note: string };

const CHIP =
  'inline-flex max-w-full items-center break-all rounded-full border border-border-light bg-surface-secondary px-2.5 py-0.5 text-xs text-text-primary';

export function GivenChips({
  names,
  empty,
  testId,
}: {
  /** Roles first, then people: each as the person reads it. */
  names: readonly string[];
  empty: GivenEmpty;
  testId?: string;
}) {
  const t = useLocalize();
  if (names.length === 0) {
    if (typeof empty === 'object') {
      return (
        <p data-testid={testId} className="text-text-secondary text-xs">
          {empty.note}
        </p>
      );
    }
    if (empty === 'everyone') {
      return (
        <ul data-testid={testId} className="flex flex-wrap gap-1.5">
          <li className={CHIP}>{t('com_tenant_settings_pool_given_everyone')}</li>
        </ul>
      );
    }
    return (
      <ul data-testid={testId} className="flex flex-wrap gap-1.5">
        <li
          className={cn(
            CHIP,
            'border-status-warning-border bg-status-warning-subtle text-status-warning gap-1 font-medium',
          )}
        >
          <TriangleAlert aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          {t('com_tenant_settings_pool_given_nobody')}
        </li>
      </ul>
    );
  }
  return (
    <ul data-testid={testId} className="flex flex-wrap gap-1.5">
      {names.map((name) => (
        <li key={name} className={CHIP}>
          {name}
        </li>
      ))}
    </ul>
  );
}

/**
 * Who uses an account or a key, with which models (LOR-835): one chip per grant, "Ann · all models" or "Sales (role) · 2 of 5 models", so
 * two people on one account can be told apart by what they have. A role is named with its hint, a service by its name. An empty list
 * says what `empty` says; `note` is a muted line under the chips.
 */
export function GrantChips({
  grants,
  listed,
  empty,
  note,
  testId,
}: {
  grants: readonly Grant[];
  /** The ids of the models the account has: what "2 of 5" counts against. */
  listed: readonly string[];
  empty: GivenEmpty;
  note?: string;
  testId?: string;
}) {
  const t = useLocalize();
  const nameOf = useHolderName();
  if (grants.length === 0) return <GivenChips names={[]} empty={empty} testId={testId} />;
  return (
    <div className="flex flex-col gap-1">
      <ul data-testid={testId} className="flex flex-wrap gap-1.5">
        {grants.map((grant) => {
          const words = grantWords(grant, listed);
          const who = nameOf(grant.who);
          return (
            <li key={grant.who} className={CHIP}>
              {words.kind === 'all'
                ? t('com_tenant_settings_pool_chip_all', { who })
                : t('com_tenant_settings_pool_chip_some', {
                    who,
                    count: words.count,
                    total: words.total,
                  })}
            </li>
          );
        })}
      </ul>
      {note ? <p className="text-text-secondary text-xs">{note}</p> : null}
    </div>
  );
}

/**
 * The panel a row opens to change who has it: a tick list (never a drop-down), what to say when nobody is ticked, and, when the person
 * may not change it, the sentence that says what permission does. `children` is whatever else that kind of row adds under the list
 * (an address to add, a save button).
 */
export function GivenPanel({
  legend,
  help,
  options,
  value,
  onChange,
  disabled,
  denied,
  emptyWarning,
  emptyNote,
  children,
}: {
  legend: string;
  help?: string;
  options: PickOption[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  /** Said when `disabled` is because of a missing permission. */
  denied?: string;
  /** Said, amber, while nothing is ticked. */
  emptyWarning?: string;
  /** Said, neutral, while nothing is ticked and that is a fine state (an administrator still has it). */
  emptyNote?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      {disabled && denied ? <Callout tone="info">{denied}</Callout> : null}
      <Checklist
        legend={legend}
        help={help}
        options={options}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
      {value.length === 0 && emptyWarning ? <Callout tone="warn">{emptyWarning}</Callout> : null}
      {value.length === 0 && emptyNote ? <Callout tone="info">{emptyNote}</Callout> : null}
      {children}
    </div>
  );
}
