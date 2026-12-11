import { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { Checklist, Callout, ENTER, FormRow } from '~/components/TenantSettings/ui';
import { Wizard } from '~/components/TenantSettings/Wizard';
import type { Primary, WizardStep } from '~/components/TenantSettings/Wizard';
import { useQueryClient } from '@tanstack/react-query';
import { AgentTable } from './MachineRow';
import { Pre, ManualSteps } from './ManualSteps';
import {
  FIRST_REPORT_MS,
  MACHINES_KEY,
  POLL_MS,
  useDecide,
  useMachines,
  useMakeTicket,
  usePairRequests,
  useRevokeTicket,
} from './api';
import { FLAGS, agentGaps, agentName, connectCommand, failureOf } from './model';
import type { Flag, Machine, PairRequest, Receives, Ticket } from './model';
import { formatAgo, formatTime } from '~/utils';

const PICK_WORD = {
  memory: { label: 'com_machines_pick_memory', hint: 'com_machines_pick_memory_help' },
  skills: { label: 'com_machines_pick_skills', hint: 'com_machines_pick_skills_help' },
  rules: { label: 'com_machines_pick_rules', hint: 'com_machines_pick_rules_help' },
  connectors: {
    label: 'com_machines_pick_connectors',
    hint: 'com_machines_pick_connectors_help',
  },
} as const satisfies Record<Flag, { label: string; hint: string }>;

const STEP = { name: 0, command: 1, approve: 2, result: 3 } as const;

/** True from the moment `iso` has passed, with no ticking: one timer, set for exactly that moment. */
function usePassed(iso: string | null): boolean {
  const [passed, setPassed] = useState(false);
  useEffect(() => {
    setPassed(false);
    if (iso === null) return undefined;
    const left = Date.parse(iso) - Date.now();
    if (!(left > 0)) {
      setPassed(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setPassed(true), left);
    return () => window.clearTimeout(timer);
  }, [iso]);
  return passed;
}

/** The command, with a Copy that says it copied; where the page has no clipboard the command is still there to select. */
function CopyCommand({ command }: { command: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [command]);
  const copy = () => {
    const writing = navigator.clipboard?.writeText(command);
    writing?.then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <>
      <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
        {copied ? (
          <Check className="mr-1.5 h-4 w-4" aria-hidden="true" />
        ) : (
          <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
        )}
        {copied ? localize('com_ui_copied') : localize('com_machines_copy')}
      </Button>
      <span role="status" className="sr-only">
        {copied ? localize('com_ui_copied') : ''}
      </span>
    </>
  );
}

/** How long Cancel waits for the head to answer that a ticket is revoked or a request refused, before it leaves anyway. */
const LEAVE_WAIT_MS = 3000;

type Props = {
  /** The ids of the machines the page listed when the wizard opened: the new machine is the one not among them. */
  known: ReadonlySet<string>;
  /** What the person's role can see, so what they can give a machine: a box their role cannot see is not offered. */
  offered: readonly Flag[];
  /** A memory-only machine whose connection this completes (its key is replaced when the new machine collects its own). */
  replaces?: Machine | null;
  /** The head's relay path, for the manual blocks. */
  relay: string;
  lang: string;
  onClose: () => void;
};

/**
 * Connecting a machine (LOR-922), four steps in the page, not a dialog. One: a name and what it receives. Two: one command carrying a
 * single-use ticket (never a key), the script to read before running it, and the manual steps closed under it. Three: the machine's
 * request, with its code to compare to the terminal's, and the person's yes or no. Four: what the machine's first report says it set up
 * for each agent. The ticket lives in this component, not in the address: a reload starts over with a new one.
 */
export function ConnectMachineWizard({
  known,
  offered,
  replaces = null,
  relay,
  lang,
  onClose,
}: Props) {
  const localize = useLocalize();
  const nameId = useId();
  const introId = useId();
  const client = useQueryClient();
  const make = useMakeTicket();
  const decide = useDecide();
  const revoke = useRevokeTicket();
  const commandRef = useRef<HTMLPreElement>(null);
  const focusCommand = useRef(false);

  const [step, setStep] = useState<number>(STEP.name);
  const [name, setName] = useState(replaces?.name ?? '');
  const [picked, setPicked] = useState<string[]>([...offered]);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [outcome, setOutcome] = useState<'refused' | 'gone' | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  /** A request of this ticket was on the page: when none is any more, it expired or was answered. */
  const seen = useRef(false);

  const receives: Receives = {
    memory: picked.includes('memory'),
    skills: picked.includes('skills'),
    rules: picked.includes('rules'),
    connectors: picked.includes('connectors'),
  };
  const nameOk = name.trim() !== '' && name.trim().length <= 60;
  const origin = window.location.origin;

  // ---- the ticket ------------------------------------------------------------------------------------------------------

  const makeTicket = (focus = false) => {
    make.mutate(
      { name: name.trim(), receives, ...(replaces ? { replaces: replaces.id } : {}) },
      {
        onSuccess: (made) => {
          seen.current = false;
          focusCommand.current = focus;
          setOutcome(null);
          decide.reset();
          setTicket(made);
          setStep(STEP.command);
        },
      },
    );
  };
  const expired = usePassed(ticket?.expiresAt ?? null);

  // ---- the machine's request ---------------------------------------------------------------------------------------------

  // Once the ticket expired with no request seen, none can come: the list of requests is not read again.
  const waiting =
    ticket !== null &&
    outcome === null &&
    (step === STEP.command || step === STEP.approve) &&
    !(expired && !seen.current);
  const requests = usePairRequests(waiting);
  // The head lists each request with the id of the ticket that spent it, and answered that id with the ticket: that is whose it is.
  const mine = ticket
    ? (requests.data?.requests ?? []).find((request) => request.ticketId === ticket.ticketId)
    : undefined;
  const asked = mine !== undefined;
  const loaded = requests.data !== undefined;
  useEffect(() => {
    if (!waiting) return;
    if (asked) {
      seen.current = true;
      setStep((now) => (now === STEP.command ? STEP.approve : now));
    } else if (loaded && seen.current) {
      setOutcome('gone');
    }
  }, [waiting, asked, loaded]);

  const answer = (request: PairRequest, decision: 'approve' | 'refuse') =>
    decide.mutate(
      { id: request.id, decision },
      {
        onSuccess: () => {
          if (decision === 'approve') {
            client.invalidateQueries(MACHINES_KEY, { exact: true });
            setStep(STEP.result);
          } else setOutcome('refused');
        },
        onError: (error) => {
          if (failureOf(error).status === 404) setOutcome('gone');
        },
      },
    );

  // ---- leaving -----------------------------------------------------------------------------------------------------------

  /** Leaves the wizard with the tab's list read again, since what it shows may have changed while the wizard was open. */
  const close = () => {
    client.invalidateQueries(MACHINES_KEY, { exact: true });
    onClose();
  };
  /**
   * Cancel: a request that waits is refused and an unspent ticket is revoked before the wizard goes, so a command left in a terminal does
   * not stay good for ten minutes. The wizard waits for the head's answer, but not for long: it goes either way.
   */
  const leave = () => {
    const pending: Promise<unknown>[] = [];
    if (step < STEP.result && outcome === null) {
      if (mine) pending.push(decide.mutateAsync({ id: mine.id, decision: 'refuse' }));
      else if (ticket && !expired) pending.push(revoke.mutateAsync(ticket.ticketId));
    }
    if (pending.length === 0) return close();
    let timer = 0;
    const giveUp = new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, LEAVE_WAIT_MS);
    });
    return void Promise.race([Promise.allSettled(pending), giveUp]).then(() => {
      window.clearTimeout(timer);
      close();
    });
  };
  /** Back from the command: the command is not wanted, so its ticket is revoked (fire and forget) and the next Next makes a new one. */
  const goBack = () => {
    if (ticket && !asked && !expired && outcome === null) revoke.mutate(ticket.ticketId);
    seen.current = false;
    setTicket(null);
    setStep(STEP.name);
  };
  // After "Make a new command" the focus goes to the new command, once it is on the page (after the step's own heading took it).
  useEffect(() => {
    if (!focusCommand.current || step !== STEP.command || !ticket) return;
    commandRef.current?.focus();
    focusCommand.current = false;
  }, [step, ticket]);

  // ---- the machine's first report ----------------------------------------------------------------------------------------

  const [settled, setSettled] = useState(false);
  const machines = useMachines(step === STEP.result, timedOut || settled ? false : POLL_MS);
  const found: Machine | undefined = ticket
    ? (machines.data?.machines ?? []).find(
        (machine) => !machine.memoryOnly && !known.has(machine.id) && machine.name === ticket.name,
      )
    : undefined;
  const reported = found?.lastSyncAt != null;
  // The machine reported: nothing is left to wait for, so the list is not read again.
  useEffect(() => {
    if (reported) setSettled(true);
  }, [reported]);
  useEffect(() => {
    if (step !== STEP.result) return undefined;
    const timer = window.setTimeout(() => setTimedOut(true), FIRST_REPORT_MS);
    return () => window.clearTimeout(timer);
  }, [step]);

  // ---- the steps ---------------------------------------------------------------------------------------------------------

  const steps: WizardStep[] = [
    { id: 'name', label: localize('com_machines_step_name') },
    { id: 'command', label: localize('com_machines_step_command') },
    { id: 'approve', label: localize('com_machines_step_approve') },
    { id: 'result', label: localize('com_machines_step_result') },
  ];

  const ticketProblem = (() => {
    if (!make.isError) return null;
    const { code } = failureOf(make.error);
    if (code === 'TOO_MANY_TICKETS') return localize('com_machines_ticket_limit');
    if (code === 'INVALID_MACHINE_NAME') return localize('com_machines_name_invalid');
    return localize('com_machines_ticket_failed');
  })();

  const newCommand = (
    <Button
      type="button"
      className="min-h-11 self-start"
      loading={make.isLoading}
      onClick={() => makeTicket(true)}
    >
      {localize('com_machines_new_command')}
    </Button>
  );

  const nameStep = (
    <>
      <FormRow
        label={localize('com_machines_name')}
        help={localize('com_machines_name_help')}
        htmlFor={nameId}
      >
        <Input
          id={nameId}
          value={name}
          maxLength={60}
          autoComplete="off"
          aria-describedby={`${nameId}-help`}
          className="border-border-medium bg-surface-secondary h-11 rounded-lg border"
          onChange={(event) => setName(event.target.value)}
        />
      </FormRow>
      <Checklist
        legend={localize('com_machines_receives_legend')}
        help={localize('com_machines_receives_help')}
        options={FLAGS.filter((flag) => offered.includes(flag)).map((flag) => ({
          value: flag,
          label: localize(PICK_WORD[flag].label),
          hint: localize(PICK_WORD[flag].hint),
        }))}
        value={picked}
        onChange={setPicked}
      />
      {ticketProblem ? (
        <Callout tone="error" icon>
          {ticketProblem}
        </Callout>
      ) : null}
    </>
  );

  const stale = expired && !asked;
  const commandStep = ticket ? (
    <>
      <Pre
        text={connectCommand(origin, ticket.ticket)}
        testId="connect-command"
        preRef={commandRef}
      />
      <div className="flex flex-wrap items-center gap-2">
        <CopyCommand command={connectCommand(origin, ticket.ticket)} />
        <Button asChild variant="outline" className="min-h-11">
          <a href={`${origin}/connect.sh`} target="_blank" rel="noopener noreferrer">
            {localize('com_machines_read_script')}
          </a>
        </Button>
      </div>
      <p className="text-text-secondary text-sm">{localize('com_machines_command_help')}</p>
      {stale ? (
        <Callout tone="warn" role="alert" icon>
          <p className="font-medium">{localize('com_machines_expired')}</p>
          <p className="text-text-secondary mt-0.5">{localize('com_machines_expired_help')}</p>
          <div className="mt-2">{newCommand}</div>
        </Callout>
      ) : (
        <p data-testid="ticket-expiry" className="text-text-secondary text-sm">
          {localize('com_machines_valid_until', { time: formatTime(ticket.expiresAt, lang) })}
        </p>
      )}
      {ticketProblem ? (
        <Callout tone="error" icon>
          {ticketProblem}
        </Callout>
      ) : null}
      <ManualSteps
        origin={origin}
        relay={relay}
        receives={ticket.receives}
        title={localize('com_machines_manual_title')}
      />
    </>
  ) : null;

  const approveStep = (() => {
    if (outcome === 'refused') {
      return (
        <>
          <Callout tone="ok" role="status" icon>
            {localize('com_machines_refused')}
          </Callout>
          {newCommand}
        </>
      );
    }
    if (outcome === 'gone') {
      return (
        <>
          <Callout tone="warn" role="alert" icon>
            {localize('com_machines_gone')}
          </Callout>
          {newCommand}
        </>
      );
    }
    if (stale && !asked) {
      return (
        <Callout tone="warn" role="alert" icon>
          <p className="font-medium">{localize('com_machines_expired')}</p>
          <p className="text-text-secondary mt-0.5">{localize('com_machines_expired_help')}</p>
          <div className="mt-2">{newCommand}</div>
        </Callout>
      );
    }
    if (!mine) {
      return <Loading label={localize('com_machines_waiting')} className="min-h-40 p-6" />;
    }
    const from =
      mine.hostname && mine.os
        ? localize('com_machines_request_from', {
            host: mine.hostname,
            os: mine.os,
            when: formatAgo(mine.createdAt, lang),
          })
        : localize('com_machines_request_when', { when: formatAgo(mine.createdAt, lang) });
    return (
      <>
        <p id={introId} className="text-text-secondary text-sm">
          {localize('com_machines_request_intro')}
        </p>
        <div
          data-testid="pair-code"
          role="img"
          aria-label={[...mine.code].filter((character) => character !== '-').join(', ')}
          aria-describedby={introId}
          className="border-border-heavy bg-surface-secondary text-text-primary rounded-lg border border-dashed px-4 py-5 text-center font-mono text-3xl font-semibold tracking-widest"
        >
          {mine.code}
        </div>
        <p className="text-text-secondary text-sm">{from}</p>
        {decide.isError && outcome === null ? (
          <Callout tone="error" icon>
            {localize('com_machines_decide_failed')}
          </Callout>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          disabled={decide.isLoading}
          onClick={() => answer(mine, 'refuse')}
        >
          {localize('com_machines_refuse')}
        </Button>
      </>
    );
  })();

  const resultStep = (() => {
    if (!found || !reported) {
      return timedOut ? (
        <Callout tone="info" role="status" icon>
          {localize('com_machines_report_later', { name: ticket?.name ?? name })}
        </Callout>
      ) : (
        <Loading
          label={localize('com_machines_report_waiting', { name: ticket?.name ?? name })}
          className="min-h-40 p-6"
        />
      );
    }
    const gaps = agentGaps(found);
    return (
      <>
        <AgentTable machine={found} />
        {gaps.length > 0 ? (
          <Callout tone="warn" icon>
            {localize('com_machines_gaps', {
              agents: gaps.map((agent) => agentName(agent.name)).join(', '),
            })}
          </Callout>
        ) : (
          <p className="text-text-secondary text-sm">{localize('com_machines_done_help')}</p>
        )}
      </>
    );
  })();

  const body = [nameStep, commandStep, approveStep, resultStep][step];
  const heading = [
    localize('com_machines_heading_name'),
    localize('com_machines_heading_command'),
    localize('com_machines_heading_approve'),
    localize('com_machines_heading_result', { name: ticket?.name ?? name }),
  ][step];

  // The foot's forward button is the step's own on the two steps that wait for the machine; the first and the last use the frame's.
  let primary: Primary | undefined;
  if (step === STEP.approve) {
    primary = {
      label: localize('com_machines_approve'),
      onClick: () => mine && answer(mine, 'approve'),
      disabled: !mine || outcome !== null || decide.isLoading,
      submit: true,
    };
  } else if (step === STEP.command) {
    primary = {
      label: localize('com_tenant_settings_next'),
      onClick: () => setStep(STEP.approve),
      disabled: stale || outcome !== null,
    };
  }

  return (
    <div className={ENTER}>
      <Wizard
        label={localize('com_machines_wizard_label')}
        steps={steps}
        index={step}
        heading={heading}
        canNext={nameOk && picked.length > 0 && !make.isLoading}
        busy={make.isLoading}
        canBack={step === STEP.command && !asked}
        primary={primary}
        cancelLabel={step === STEP.result ? localize('com_machines_close') : undefined}
        doLabel={localize('com_machines_done')}
        onBack={goBack}
        onNext={() => makeTicket()}
        onDo={close}
        onCancel={leave}
      >
        {body}
      </Wizard>
    </div>
  );
}

/**
 * Opens the wizard once the page's machines are known, and freezes their ids there: the machine the wizard waits for is the one that is
 * not among them, so a list that later grows must not move the line.
 */
export function MachineWizardHost({
  replacesId,
  offered,
  lang,
  onClose,
}: {
  replacesId: string | null;
  offered: readonly Flag[];
  lang: string;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const machines = useMachines(true);
  const data = machines.data;
  const [known, setKnown] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (data && known === null) setKnown(new Set(data.machines.map((machine) => machine.id)));
  }, [data, known]);
  if (machines.isError) {
    return <Callout tone="error">{localize('com_machines_unavailable')}</Callout>;
  }
  if (!data || known === null) {
    return <Loading label={localize('com_machines_loading')} />;
  }
  return (
    <ConnectMachineWizard
      known={known}
      offered={offered}
      replaces={
        data.machines.find((machine) => machine.memoryOnly && machine.id === replacesId) ?? null
      }
      relay={data.remotePath}
      lang={lang}
      onClose={onClose}
    />
  );
}
