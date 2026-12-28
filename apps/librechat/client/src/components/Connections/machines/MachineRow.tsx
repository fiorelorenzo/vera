import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, KeyRound, Pencil, PowerOff, Trash2 } from 'lucide-react';
import { Button, Input, StatusBadge } from '@librechat/client';
import { LOOK as SHARED } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn, formatAgo, formatDay } from '~/utils';
import { Callout, ENTER, StepDialog } from '~/components/TenantSettings/ui';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { Cell, GridRow } from '~/components/TenantSettings/models/Grid';
import {
  FLAGS,
  SKILL_ORIGINS,
  agentGaps,
  agentInitials,
  agentName,
  machineState,
  receivedFlags,
} from './model';
import type {
  Flag,
  Machine,
  MachineAgent,
  MachineState,
  MachinesAnswer,
  SkillCounts,
  SkillOrigin,
} from './model';
import { failureOf } from './model';
import {
  useMachineActivity,
  useMachineCalls,
  useRemoveMachine,
  useRenameMachine,
  useRotateKey,
} from './api';
import { ManualSteps } from './ManualSteps';
import { MachineHooks } from './MachineHooks';
import { MachineServices } from './MachineServices';

const LOOK: Record<MachineState, Look> = {
  synced: SHARED.done,
  stale: SHARED.attention,
  new: SHARED.waiting,
  attention: SHARED.failed,
  ended: SHARED.stopped,
  revoked: { tone: 'warning', icon: PowerOff },
};

const STATE_WORD = {
  synced: 'com_machines_state_synced',
  stale: 'com_machines_state_stale',
  new: 'com_machines_state_new',
  attention: 'com_machines_state_attention',
  ended: 'com_machines_state_ended',
  revoked: 'com_machines_state_revoked',
} as const satisfies Record<MachineState, string>;

const FLAG_WORD = {
  memory: 'com_machines_flag_memory',
  skills: 'com_machines_flag_skills',
  rules: 'com_machines_flag_rules',
  connectors: 'com_machines_flag_connectors',
} as const satisfies Record<Flag, string>;

const ORIGIN_WORD = {
  authored: 'com_machines_origin_authored',
  agent: 'com_machines_origin_agent',
  learned: 'com_machines_origin_learned',
  vendored: 'com_machines_origin_vendored',
  product: 'com_machines_origin_product',
  team: 'com_machines_origin_team',
} as const satisfies Record<SkillOrigin, string>;

/** The agents a machine found, as chips of two letters beside the agent's name; the letters are decoration, the name is the text. */
export function AgentChips({ agents }: { agents: MachineAgent[] }) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {agents.map((agent) => (
        <li
          key={agent.name}
          className="bg-surface-tertiary text-text-primary inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs"
        >
          <span
            aria-hidden="true"
            className="bg-surface-primary text-text-secondary rounded-sm px-1 font-mono font-semibold"
          >
            {agentInitials(agent.name)}
          </span>
          {agentName(agent.name)}
        </li>
      ))}
    </ul>
  );
}

/** "Memory · Skills · Rules · Connectors": what the machine is meant to receive. */
export function ReceivesText({ machine }: { machine: Pick<Machine, 'receives'> }) {
  const localize = useLocalize();
  const flags = receivedFlags(machine.receives);
  return (
    <span className="text-sm">
      {flags.length === 0
        ? localize('com_machines_receives_nothing')
        : flags.map((flag) => localize(FLAG_WORD[flag])).join(' \u00b7 ')}
    </span>
  );
}

/** What is configured on each agent the machine found: a row per agent, a column per thing the machine can receive. */
export function AgentTable({ machine }: { machine: Machine }) {
  const localize = useLocalize();
  if (machine.agents.length === 0) {
    return <p className="text-text-secondary text-sm">{localize('com_machines_no_agents')}</p>;
  }
  return (
    <>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-text-secondary text-left text-xs">
            <th scope="col" className="py-1 pr-3 font-semibold">
              {localize('com_machines_col_agent')}
            </th>
            {FLAGS.map((flag) => (
              <th key={flag} scope="col" className="py-1 pr-3 font-semibold">
                {localize(FLAG_WORD[flag])}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {machine.agents.map((agent) => (
            <tr key={agent.name} className="border-border-light border-t">
              <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                {agentName(agent.name)}
                {agent.version ? (
                  <span className="text-text-secondary ml-1 text-xs">{agent.version}</span>
                ) : null}
              </th>
              {FLAGS.map((flag) => {
                const asked = machine.receives[flag] === true;
                const done = agent.configured[flag] === true;
                return (
                  <td
                    key={flag}
                    className={cn(
                      'py-1.5 pr-3',
                      asked && done && 'text-status-success font-medium',
                    )}
                  >
                    {asked ? (
                      localize(done ? 'com_machines_yes' : 'com_machines_not_yet')
                    ) : (
                      <>
                        <span aria-hidden="true">{'\u00b7'}</span>
                        <span className="sr-only">{localize('com_machines_not_asked')}</span>
                      </>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-text-secondary mt-2 text-xs">{localize('com_machines_later_agent')}</p>
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 text-sm">
      <dt className="text-text-secondary">{label}</dt>
      <dd className="min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}

/** The skills the machine's client reported receiving, a line per origin that has any, and the total. */
function SkillsText({ skills }: { skills: SkillCounts | null }) {
  const localize = useLocalize();
  if (skills === null) {
    return <span className="text-text-secondary">{localize('com_machines_skills_unknown')}</span>;
  }
  const total = SKILL_ORIGINS.reduce((sum, origin) => sum + skills[origin], 0);
  if (total === 0) return <span>{localize('com_machines_skills_none')}</span>;
  return (
    <ul>
      {SKILL_ORIGINS.filter((origin) => skills[origin] > 0).map((origin) => (
        <li key={origin}>
          {localize('com_machines_skills_line', {
            origin: localize(ORIGIN_WORD[origin]),
            n: skills[origin],
          })}
        </li>
      ))}
      <li className="font-medium">{localize('com_machines_total', { total })}</li>
    </ul>
  );
}

/** What the machine wrote to the person's library, read when the row opens: how many entries, and the newest. */
function WroteText({ id, lang }: { id: string; lang: string }) {
  const localize = useLocalize();
  const activity = useMachineActivity(id, true);
  if (activity.isError) {
    return (
      <span role="status" className="text-text-secondary">
        {localize('com_machines_wrote_failed')}
      </span>
    );
  }
  if (!activity.data) {
    return (
      <span role="status" className="text-text-secondary text-xs">
        {localize('com_machines_wrote_loading')}
      </span>
    );
  }
  const [newest] = activity.data.entries;
  if (!newest) return <span>{localize('com_machines_wrote_none')}</span>;
  return (
    <ul>
      <li className="font-medium">
        {localize('com_machines_total', { total: activity.data.entries.length })}
      </li>
      <li>
        {localize('com_machines_wrote_newest', {
          what: `${newest.op} ${newest.subject}`,
          actor: newest.actor,
          when: formatAgo(newest.at, lang),
        })}
      </li>
    </ul>
  );
}

const CALL_WORD = {
  ok: 'com_machines_call_ok',
  error: 'com_machines_call_error',
  timeout: 'com_machines_call_timeout',
  refused: 'com_machines_call_refused',
} as const;

/** The connector calls Vera relayed for the machine, read when the row opens: the newest few. */
function CallsText({ id, lang }: { id: string; lang: string }) {
  const localize = useLocalize();
  const { data, isError } = useMachineCalls(id, true);
  if (isError) {
    return <span className="text-text-secondary">{localize('com_machines_calls_failed')}</span>;
  }
  if (!data) return null;
  if (data.calls.length === 0) return <span>{localize('com_machines_calls_none')}</span>;
  return (
    <ul>
      {data.calls.slice(0, 5).map((call) => (
        <li key={`${call.at}-${call.server}-${call.tool}`} className="break-words">
          {`${call.server} \u00b7 ${call.tool} \u00b7 ${localize(CALL_WORD[call.result])} \u00b7 ${formatAgo(call.at, lang)}`}
        </li>
      ))}
    </ul>
  );
}

/** The proposals that wait for the person, and whether the machine has the library's current revision: each is "not known" when the service did not say. */
function RulesText({
  revision,
  rules,
}: {
  revision: string | null;
  rules: MachinesAnswer['rules'];
}) {
  const localize = useLocalize();
  const { openProposals, currentRevision } = rules;
  let proposals = localize('com_machines_rules_proposals_unknown');
  if (openProposals === 0) proposals = localize('com_machines_rules_proposals_none');
  else if (openProposals !== null) {
    proposals = localize('com_machines_rules_proposals', { count: openProposals });
  }
  let behind = localize('com_machines_rules_revision_unknown');
  if (revision !== null && currentRevision !== null) {
    behind = localize(
      revision === currentRevision
        ? 'com_machines_rules_revision_current'
        : 'com_machines_rules_revision_behind',
    );
  }
  return (
    <ul>
      <li>{proposals}</li>
      <li>{behind}</li>
    </ul>
  );
}

/**
 * What is configured per agent, what it receives, when it last synced and was last seen. An active machine adds the library's facts
 * (skills by origin, what it wrote, the rules) and "Configure by hand"; a disconnected one has only the facts, since its key no longer works.
 * Rename and Disconnect or Remove are in the row's three-dot menu, each in its own dialog.
 */
function Details({
  machine,
  lang,
  relay,
  rules,
}: {
  machine: Machine;
  lang: string;
  relay: string;
  rules: MachinesAnswer['rules'];
}) {
  const localize = useLocalize();
  const when = (iso: string | null) =>
    iso ? formatAgo(iso, lang) : localize('com_machines_never');
  const gaps = agentGaps(machine);
  const active = machineState(machine) !== 'revoked';

  return (
    <div data-testid={`machine-details-${machine.id}`} className={cn('flex flex-col gap-4', ENTER)}>
      <div className="grid gap-x-8 gap-y-4 md:grid-cols-2">
        <section aria-label={localize('com_machines_details_configured')}>
          <h4 className="mb-1.5 text-sm font-semibold">
            {localize('com_machines_details_configured')}
          </h4>
          <AgentTable machine={machine} />
        </section>
        <section aria-label={localize('com_machines_details_activity')}>
          <h4 className="mb-1.5 text-sm font-semibold">
            {localize('com_machines_details_activity')}
          </h4>
          <dl className="flex flex-col gap-1">
            <Fact label={localize('com_machines_receives')}>
              <ReceivesText machine={machine} />
            </Fact>
            <Fact label={localize('com_machines_last_sync')}>{when(machine.lastSyncAt)}</Fact>
            <Fact label={localize('com_machines_last_seen')}>{when(machine.lastSeenAt)}</Fact>
            <Fact label={localize('com_machines_connected')}>
              {formatDay(machine.createdAt, lang)}
            </Fact>
            {machine.clientVersion ? (
              <Fact label={localize('com_machines_client')}>{machine.clientVersion}</Fact>
            ) : null}
            <Fact label={localize('com_machines_key_start')}>
              {machine.keyPending ? (
                <span className="text-text-secondary">{localize('com_machines_key_pending')}</span>
              ) : (
                <code className="font-mono text-xs">{machine.keyPrefix}</code>
              )}
            </Fact>
          </dl>
        </section>
      </div>
      {active ? (
        <section aria-label={localize('com_machines_details_library')}>
          <h4 className="mb-1.5 text-sm font-semibold">
            {localize('com_machines_details_library')}
          </h4>
          <dl className="flex flex-col gap-1">
            <Fact label={localize('com_machines_skills_label')}>
              <SkillsText skills={machine.skills} />
            </Fact>
            <Fact label={localize('com_machines_wrote_label')}>
              <WroteText id={machine.id} lang={lang} />
            </Fact>
            <Fact label={localize('com_machines_calls_label')}>
              <CallsText id={machine.id} lang={lang} />
            </Fact>
            <Fact label={localize('com_machines_rules_label')}>
              <RulesText revision={machine.revision} rules={rules} />
            </Fact>
          </dl>
        </section>
      ) : null}
      {active && machine.services ? <MachineServices machine={machine} /> : null}
      {active ? <MachineHooks machine={machine} /> : null}
      {gaps.length > 0 ? (
        <Callout tone="error" icon>
          {localize('com_machines_gaps', { agents: gaps.map((a) => agentName(a.name)).join(', ') })}
        </Callout>
      ) : null}
      {active ? (
        <ManualSteps
          origin={window.location.origin}
          relay={relay}
          receives={machine.receives}
          title={localize('com_machines_configure_by_hand')}
          className="mt-0"
        />
      ) : null}
    </div>
  );
}

/** Renaming a machine: one field, saved from the dialog. */
function RenameDialog({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const localize = useLocalize();
  const rename = useRenameMachine();
  const nameId = useId();
  const [name, setName] = useState(machine.name);
  const refused = failureOf(rename.error).code === 'INVALID_MACHINE_NAME';
  const failed = rename.isError
    ? localize(refused ? 'com_machines_name_invalid' : 'com_machines_rename_failed')
    : null;
  const save = () => {
    const next = name.trim();
    if (next === '' || next === machine.name) return onClose();
    rename.mutate({ id: machine.id, name: next }, { onSuccess: onClose });
  };
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_machines_rename')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={rename.isLoading}
            disabled={name.trim() === ''}
            data-testid={`machine-rename-save-${machine.id}`}
            onClick={save}
          >
            {localize('com_machines_rename_save')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label htmlFor={nameId} className="text-text-secondary text-xs font-semibold">
          {localize('com_machines_name')}
        </label>
        <Input
          id={nameId}
          value={name}
          maxLength={60}
          autoComplete="off"
          className="border-border-medium bg-surface-secondary h-11 rounded-lg border"
          onChange={(event) => setName(event.target.value)}
        />
      </form>
      {failed ? (
        <p role="alert" className="text-status-error text-xs">
          {failed}
        </p>
      ) : null}
    </StepDialog>
  );
}

/** Rotating a machine's key: the old one stops at once, so it is confirmed first. */
function RotateDialog({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const localize = useLocalize();
  const rotate = useRotateKey();
  const { code } = failureOf(rotate.error);
  let failed: TranslationKeys = 'com_machines_rotate_failed';
  if (code === 'PAIR_AGAIN') failed = 'com_machines_rotate_pair';
  if (code === 'MACHINE_KEY_ENDED') failed = 'com_machines_rotate_ended';
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_machines_rotate')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={rotate.isLoading}
            data-testid={`machine-rotate-confirm-${machine.id}`}
            onClick={() => rotate.mutate(machine.id, { onSuccess: onClose })}
          >
            {localize('com_machines_rotate')}
          </Button>
        </>
      }
    >
      <p className="text-sm font-medium">
        {localize('com_machines_rotate_confirm', { name: machine.name })}
      </p>
      <p className="text-text-secondary text-sm">{localize('com_machines_rotate_help')}</p>
      {rotate.isError ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(failed)}
        </p>
      ) : null}
    </StepDialog>
  );
}

/** Disconnecting a machine (its key stops working) or removing one that is already disconnected, confirmed before it does anything. */
function RemoveDialog({
  machine,
  onClose,
  onRemoved,
}: {
  machine: Machine;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const localize = useLocalize();
  const remove = useRemoveMachine();
  const revoked = machineState(machine) === 'revoked';
  const kind = revoked ? 'remove' : 'disconnect';
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize(revoked ? 'com_machines_remove' : 'com_machines_disconnect')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            loading={remove.isLoading}
            data-testid={`machine-${kind}-confirm-${machine.id}`}
            onClick={() =>
              remove.mutate(machine.id, {
                onSuccess: () => {
                  onClose();
                  onRemoved();
                },
              })
            }
          >
            {localize(revoked ? 'com_machines_remove' : 'com_machines_disconnect')}
          </Button>
        </>
      }
    >
      <p className="text-sm font-medium">
        {localize(revoked ? 'com_machines_remove_confirm' : 'com_machines_disconnect_confirm', {
          name: machine.name,
        })}
      </p>
      <p className="text-text-secondary text-sm">
        {localize(revoked ? 'com_machines_remove_help' : 'com_machines_disconnect_help')}
      </p>
      {remove.isError ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(revoked ? 'com_machines_remove_failed' : 'com_machines_disconnect_failed')}
        </p>
      ) : null}
    </StepDialog>
  );
}

/**
 * One machine: its name with the system and the day it was connected, its state in colour, icon and words with when, the agents it found as
 * chips, what it receives, and Details, which opens what is configured per agent.
 */
export function MachineRow({
  machine,
  lang,
  relay,
  rules,
  open,
  onToggle,
  owner,
}: {
  machine: Machine;
  lang: string;
  /** The head's relay path, for the manual blocks of the details. */
  relay: string;
  rules: MachinesAnswer['rules'];
  open: boolean;
  onToggle: () => void;
  /**
   * An administrator's list of everyone's machines: whose it is, as a mark and a name (`null` for a person the head no longer has). The row
   * then has an owner and its client's version and no Details: what a machine holds and wrote is its person's to read, and the actions are theirs.
   */
  owner?: ReactNode;
}) {
  const localize = useLocalize();
  const panelId = useId();
  const [dialog, setDialog] = useState<'rename' | 'rotate' | 'remove' | null>(null);
  const state = machineState(machine);
  const look = LOOK[state];
  const day = formatDay(machine.createdAt, lang);
  let meta = localize('com_machines_meta_connected', { date: day });
  if (machine.os) meta = localize('com_machines_meta_os', { os: machine.os, date: day });
  const note = (() => {
    switch (state) {
      case 'synced':
        return machine.lastSyncAt
          ? localize('com_machines_note_synced', { when: formatAgo(machine.lastSyncAt, lang) })
          : null;
      case 'attention':
        return localize('com_machines_note_attention');
      case 'stale':
        return machine.lastSyncAt
          ? localize('com_machines_note_stale', { when: formatAgo(machine.lastSyncAt, lang) })
          : localize('com_machines_note_never');
      case 'new':
        return localize('com_machines_note_new');
      case 'ended':
        return localize('com_machines_note_ended', {
          date: formatDay(machine.endsAt ?? '', lang),
        });
      case 'revoked':
        return localize('com_machines_note_revoked');
      default:
        return machine.lastSeenAt
          ? localize('com_machines_note_used', { when: formatAgo(machine.lastSeenAt, lang) })
          : localize('com_machines_note_unused');
    }
  })();
  /** When the key was last used and when it ends, for as long as it works. */
  let keyLine: string | null = null;
  if (machine.endsAt && state !== 'ended' && state !== 'revoked') {
    const date = formatDay(machine.endsAt, lang);
    keyLine = machine.lastSeenAt
      ? localize('com_machines_key_used_ends', {
          when: formatAgo(machine.lastSeenAt, lang),
          date,
        })
      : localize('com_machines_key_unused_ends', { date });
  }
  const status = (
    <>
      <StatusBadge {...look} label={localize(STATE_WORD[state])} />
      {note ? <span className="text-text-secondary block text-xs">{note}</span> : null}
      {keyLine ? <span className="text-text-secondary block text-xs">{keyLine}</span> : null}
    </>
  );

  if (owner !== undefined) {
    return (
      <GridRow
        columns="machinesAll"
        testId={`machine-${machine.id}`}
        state={state}
        className={ENTER}
      >
        <Cell label={localize('com_machines_col_machine')}>
          <span className="block min-w-0 text-sm font-semibold break-words">{machine.name}</span>
          <span className="text-text-secondary block text-xs">{meta}</span>
        </Cell>
        <Cell label={localize('com_tenant_settings_browsers_owner')}>
          {owner ?? (
            <span className="text-text-secondary text-sm">
              {localize('com_tenant_settings_browsers_owner_none')}
            </span>
          )}
        </Cell>
        <Cell label={localize('com_machines_col_state')}>{status}</Cell>
        <Cell label={localize('com_machines_col_agents')}>
          {machine.agents.length > 0 ? (
            <AgentChips agents={machine.agents} />
          ) : (
            <span className="text-text-secondary text-xs">
              {localize('com_machines_agents_none')}
            </span>
          )}
        </Cell>
        <Cell label={localize('com_machines_receives')}>
          <ReceivesText machine={machine} />
        </Cell>
        <Cell
          label={localize('com_machines_client')}
          className="text-sm tabular-nums md:text-right"
        >
          {machine.clientVersion ?? (
            <span className="text-text-secondary">{localize('com_machines_not_yet')}</span>
          )}
        </Cell>
      </GridRow>
    );
  }

  return (
    <GridRow
      columns="machines"
      testId={`machine-${machine.id}`}
      state={state}
      className={ENTER}
      panelId={panelId}
      panel={
        open ? <Details machine={machine} lang={lang} relay={relay} rules={rules} /> : undefined
      }
    >
      <Cell label={localize('com_machines_col_machine')}>
        <span className="block min-w-0 text-sm font-semibold break-words">{machine.name}</span>
        <span className="text-text-secondary block text-xs">{meta}</span>
      </Cell>
      <Cell label={localize('com_machines_col_state')}>{status}</Cell>
      <Cell label={localize('com_machines_col_agents')}>
        {machine.agents.length > 0 ? (
          <AgentChips agents={machine.agents} />
        ) : (
          <span className="text-text-secondary text-xs">
            {localize('com_machines_agents_none')}
          </span>
        )}
      </Cell>
      <Cell label={localize('com_machines_receives')}>
        <ReceivesText machine={machine} />
      </Cell>
      <Cell actions layout="row">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={localize(open ? 'com_machines_close_label' : 'com_machines_details_label', {
            name: machine.name,
          })}
          data-testid={`machine-toggle-${machine.id}`}
          onClick={onToggle}
        >
          {localize(open ? 'com_machines_close' : 'com_machines_details')}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'ml-1.5 h-4 w-4 motion-safe:transition-transform motion-safe:duration-200',
              open && 'rotate-180',
            )}
          />
        </Button>
        <RowMenu
          subject={machine.name}
          testId={`machine-menu-${machine.id}`}
          items={[
            ...(state === 'revoked'
              ? []
              : [
                  {
                    id: 'rename',
                    icon: Pencil,
                    label: localize('com_machines_rename'),
                    onSelect: () => setDialog('rename'),
                  },
                  {
                    id: 'rotate',
                    icon: KeyRound,
                    label: localize('com_machines_rotate'),
                    onSelect: () => setDialog('rotate'),
                  },
                ]),
            {
              id: state === 'revoked' ? 'remove' : 'disconnect',
              icon: state === 'revoked' ? Trash2 : PowerOff,
              label: localize(
                state === 'revoked' ? 'com_machines_remove' : 'com_machines_disconnect',
              ),
              destructive: true,
              onSelect: () => setDialog('remove'),
            },
          ]}
        />
        {dialog === 'rename' ? (
          <RenameDialog machine={machine} onClose={() => setDialog(null)} />
        ) : null}
        {dialog === 'rotate' ? (
          <RotateDialog machine={machine} onClose={() => setDialog(null)} />
        ) : null}
        {dialog === 'remove' ? (
          <RemoveDialog
            machine={machine}
            onClose={() => setDialog(null)}
            onRemoved={() => open && onToggle()}
          />
        ) : null}
      </Cell>
    </GridRow>
  );
}
