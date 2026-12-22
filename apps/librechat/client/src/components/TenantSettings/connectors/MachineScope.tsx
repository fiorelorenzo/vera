import { useId } from 'react';
import { useMachines } from '~/components/Connections/machines/api';
import { useGetUserQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { useAllMachines } from '../useAllMachines';
import { Checklist } from '../ui';
import { Fold } from './Fold';

type Mode = 'all' | 'none' | 'listed';

const MODE_WORD = {
  all: 'com_tenant_settings_connectors_machines_all',
  none: 'com_tenant_settings_connectors_machines_none',
  listed: 'com_tenant_settings_connectors_machines_listed',
} as const satisfies Record<Mode, TranslationKeys>;

/** What the radios show for `servers[].machines`: what the Settings service does with it, an unset one included. */
const modeOf = (value: unknown, unset: Mode): Mode => {
  if (Array.isArray(value)) return 'listed';
  return value === 'all' || value === 'none' ? value : unset;
};

/** The machines to tick, read only while the fold is open on them; an entry of a machine not listed stays, to be unticked. */
function MachineList({
  value,
  canList,
  disabled,
  onChange,
}: {
  value: string[];
  canList: boolean;
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const localize = useLocalize();
  /* With `users.manage` everyone's machines; without it the person's own, which are the ones they can name. */
  const all = useAllMachines(canList);
  const own = useMachines(!canList);
  const { data: user } = useGetUserQuery();
  const machines = canList
    ? (all.data?.machines ?? []).map((machine) => ({
        machine,
        email: machine.owner?.email,
        who: machine.owner?.name ?? machine.owner?.email,
      }))
    : (own.data?.machines ?? []).map((machine) => ({
        machine,
        email: user?.email,
        who: undefined,
      }));
  const options = machines.flatMap(({ machine, email, who }) =>
    email && !machine.revokedAt
      ? [
          {
            value: `${email.toLowerCase()}/${machine.id}`,
            label: who ? `${machine.name} \u00b7 ${who}` : machine.name,
          },
        ]
      : [],
  );
  return (
    <Checklist
      legend={localize('com_tenant_settings_connectors_machines_which')}
      options={options}
      value={value}
      onChange={onChange}
      disabled={disabled}
      empty={localize('com_tenant_settings_connectors_machines_empty')}
    />
  );
}

/**
 * Which connected machines receive one connector (`servers[].machines`): all, none, or the ones ticked, each named `<email>/<machine id>`.
 * Unset, a connector goes where the voices that use it do, so one no voice uses reaches no machine until a choice is made; the web search
 * reaches none.
 */
export function MachineScope({
  value,
  unset,
  canList,
  disabled,
  onChange,
}: {
  value: unknown;
  unset: 'all' | 'none';
  /** Holds `users.manage`, which lists everyone's machines; without it the person's own are listed. */
  canList: boolean;
  disabled: boolean;
  onChange: (next: 'all' | 'none' | string[]) => void;
}) {
  const localize = useLocalize();
  const name = useId();
  const mode = modeOf(value, unset);
  return (
    <Fold
      title={localize('com_tenant_settings_connectors_machines_title')}
      help={localize(MODE_WORD[mode])}
      className="mt-2"
    >
      <p className="text-text-secondary pt-3 text-xs">
        {localize('com_tenant_settings_connectors_machines_help')}
      </p>
      <fieldset disabled={disabled} className="py-1">
        <legend className="sr-only">
          {localize('com_tenant_settings_connectors_machines_title')}
        </legend>
        <div className="mt-1 flex flex-wrap gap-x-6">
          {(Object.keys(MODE_WORD) as Mode[]).map((choice) => (
            <label
              key={choice}
              className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm"
            >
              <input
                type="radio"
                name={name}
                className="h-5 w-5 shrink-0"
                checked={mode === choice}
                onChange={() => onChange(choice === 'listed' ? [] : choice)}
              />
              {localize(MODE_WORD[choice])}
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'listed' ? (
        <MachineList
          value={Array.isArray(value) ? (value as string[]) : []}
          canList={canList}
          disabled={disabled}
          onChange={onChange}
        />
      ) : null}
    </Fold>
  );
}
