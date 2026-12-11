import { useId } from 'react';
import { CircleAlert, CircleCheck, Clock, Info, Pencil, PowerOff } from 'lucide-react';
import { Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { agentName, hooksWaiting, HOOK_IDS } from './model';
import type { HookId, HookState, Machine } from './model';
import { useSetMachineHooks } from './api';

const HOOK_WORD = {
  'reflect-gate': ['com_machines_hook_reflect_gate', 'com_machines_hook_reflect_gate_help'],
  'gmail-format-guard': [
    'com_machines_hook_gmail_format_guard',
    'com_machines_hook_gmail_format_guard_help',
  ],
  'ui-render-reminder': [
    'com_machines_hook_ui_render_reminder',
    'com_machines_hook_ui_render_reminder_help',
  ],
} as const satisfies Record<HookId, readonly [string, string]>;

/** A hook's state for one agent, in colour, icon and words together. */
const LOOK = {
  installed: {
    tone: 'text-status-success',
    Icon: CircleCheck,
    word: 'com_machines_hook_state_installed',
  },
  edited: { tone: 'text-status-warning', Icon: Pencil, word: 'com_machines_hook_state_edited' },
  off: { tone: 'text-text-secondary', Icon: PowerOff, word: 'com_machines_hook_state_off' },
  absent: { tone: 'text-status-error', Icon: CircleAlert, word: 'com_machines_hook_state_absent' },
  skipped: { tone: 'text-text-secondary', Icon: Info, word: 'com_machines_hook_state_skipped' },
} as const satisfies Record<HookState, { tone: string; Icon: typeof CircleCheck; word: string }>;

/** What the machine's client reported of one hook, per agent; "Not reported yet" before it reported any. */
function HookStates({ machine, hook }: { machine: Machine; hook: HookId }) {
  const localize = useLocalize();
  const states = machine.hookStates.filter((report) => report.hook === hook);
  if (states.length === 0) {
    return (
      <p className="text-text-secondary text-xs">{localize('com_machines_hooks_unreported')}</p>
    );
  }
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1">
      {states.map(({ agent, state }) => {
        const { tone, Icon, word } = LOOK[state];
        return (
          <li
            key={agent}
            className={cn('flex items-center gap-1.5 text-xs font-medium', tone)}
            data-testid={`machine-hook-state-${machine.id}-${hook}-${agent}`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {agentName(agent)}
              <span aria-hidden="true"> · </span>
              <span className="sr-only">: </span>
              {localize(word)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function HookRow({ machine, hook }: { machine: Machine; hook: HookId }) {
  const localize = useLocalize();
  const set = useSetMachineHooks();
  const nameId = useId();
  const [name, help] = HOOK_WORD[hook];
  const waiting = hooksWaiting(machine);
  return (
    <li className="flex flex-col gap-1.5 py-2.5" data-testid={`machine-hook-${machine.id}-${hook}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span id={nameId} className="text-text-primary text-sm font-medium">
            {localize(name)}
          </span>
          <p className="text-text-secondary mt-0.5 text-xs">{localize(help)}</p>
        </div>
        <Switch
          aria-labelledby={nameId}
          checked={machine.hooks[hook] !== false}
          disabled={set.isLoading}
          onCheckedChange={(on) => set.mutate({ id: machine.id, hooks: { [hook]: on } })}
        />
      </div>
      {waiting ? (
        <p className="text-text-secondary flex items-center gap-1.5 text-xs font-medium">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {localize('com_machines_hooks_waiting')}
        </p>
      ) : (
        <HookStates machine={machine} hook={hook} />
      )}
      {set.isError ? (
        <p role="alert" className="text-status-error text-xs">
          {localize('com_machines_hooks_failed')}
        </p>
      ) : null}
    </li>
  );
}

/**
 * The product's hooks on one machine (LOR-944): each with its switch, saved at once, and what the machine's client reported for each coding agent. A change reaches the
 * machine at its next sync, so until it has synced the row says it is waiting rather than showing a state that is about to change.
 */
export function MachineHooks({ machine }: { machine: Machine }) {
  const localize = useLocalize();
  return (
    <section aria-label={localize('com_machines_hooks_title')}>
      <h4 className="mb-0.5 text-sm font-semibold">{localize('com_machines_hooks_title')}</h4>
      <p className="text-text-secondary text-xs">{localize('com_machines_hooks_help')}</p>
      <ul className="divide-border-light divide-y">
        {HOOK_IDS.map((hook) => (
          <HookRow key={hook} machine={machine} hook={hook} />
        ))}
      </ul>
    </section>
  );
}
