/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What the coding-agent surfaces (the chips over the composer, the launch card, the sidebar marks, the panel) agree
 * on, without drawing anything (LOR-713 to LOR-715): the states an agent is shown in, each with a word, an icon
 * and a colour pair, and how a conversation's counts read as one state.
 * Two states that end a run are never one icon (LOR-1052, docs/design/DECISIONS.md, 2026-12-01): `failed` is a warning triangle in the
 * error colour and `stopped` a circle with a square in the quiet grey, which is on purpose: a stopped agent is not an error.
 * Pure, so the rules are testable without a render. The class names are whole literals on purpose: Tailwind finds a
 * class by reading the source, never by assembling it.
 */
import { CircleCheck, CircleHelp, CircleStop, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import type { TenantRun, TenantRunStatus } from '~/hooks/useTenantRuns';
import type { TenantRunCounts } from '~/hooks/useTenantRunPanel';
import AgentLoader from './AgentLoader';

/** What an agent can be shown as. `closed` is a run the dispatch layer no longer lists (reaped): only a card ever
 * draws it, a chip or a sidebar mark never does. */
export type AgentState = TenantRunStatus | 'closed';

export interface AgentStateStyle {
  /** The state word: `Ti aspetta`, `Al lavoro`, `Completato`, `Non riuscito`, `Fermato`. */
  key: TranslationKeys;
  /** The icon and word, in the state's colour. */
  text: string;
  /** The pill: border, fill and word. */
  pill: string;
  /** The fill alone, for a chip or a card that waits. */
  subtle: string;
  /** The small dot that marks a finished agent nobody opened. */
  dot: string;
  /** The icon of the state: a drawn icon, and for a working agent the loader (`AgentLoader`), which takes an icon's box. */
  icon: LucideIcon | typeof AgentLoader;
}

export const AGENT_STATE: Record<AgentState, AgentStateStyle> = {
  waiting: {
    key: 'com_ui_agents_state_waiting',
    icon: CircleHelp,
    text: 'text-status-warning',
    pill: 'border-status-warning-border bg-status-warning-subtle text-status-warning',
    subtle: 'border-status-warning-border bg-status-warning-subtle',
    dot: 'bg-status-warning',
  },
  running: {
    key: 'com_ui_agents_state_working',
    icon: AgentLoader,
    text: 'text-accent-primary',
    pill: 'border-accent-primary/40 bg-accent-primary/10 text-accent-primary',
    subtle: 'border-accent-primary/40 bg-accent-primary/10',
    dot: 'bg-accent-primary',
  },
  finished: {
    key: 'com_ui_agents_state_finished',
    icon: CircleCheck,
    text: 'text-status-success',
    pill: 'border-status-success-border bg-status-success-subtle text-status-success',
    subtle: 'border-status-success-border bg-status-success-subtle',
    dot: 'bg-accent-primary',
  },
  failed: {
    key: 'com_ui_agents_state_failed',
    icon: TriangleAlert,
    text: 'text-status-error',
    pill: 'border-status-error-border bg-status-error-subtle text-status-error',
    subtle: 'border-status-error-border bg-status-error-subtle',
    dot: 'bg-accent-primary',
  },
  stopped: {
    key: 'com_ui_agents_state_stopped',
    icon: CircleStop,
    text: 'text-status-neutral',
    pill: 'border-status-neutral-border bg-status-neutral-subtle text-status-neutral',
    subtle: 'border-status-neutral-border bg-status-neutral-subtle',
    dot: 'bg-accent-primary',
  },
  closed: {
    key: 'com_ui_agents_state_closed',
    icon: CircleCheck,
    text: 'text-status-neutral',
    pill: 'border-status-neutral-border bg-status-neutral-subtle text-status-neutral',
    subtle: 'border-status-neutral-border bg-status-neutral-subtle',
    dot: 'bg-accent-primary',
  },
};

/** The state a start tool's `structuredContent` names, before the run's own list has it. The dispatch layer's raw
 * state: a run that was only just reserved reads `starting`, so it reads as working. */
export function stateOfRaw(raw: string | null | undefined): TenantRunStatus {
  switch (raw) {
    case 'starting':
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'stale':
      return 'stopped';
    default:
      return raw == null || raw === '' ? 'running' : 'finished';
  }
}

/** What the one coding agent is called wherever a card, a chip or the panel's header names it. */
export const AGENT_NAME = 'omp';

/** What a run is called when a line needs one: its subject, else its identifier. */
export const runTitle = (run: Pick<TenantRun, 'subject' | 'identifier'>): string =>
  run.subject != null && run.subject.trim() !== '' ? run.subject : run.identifier;

/** A run that is over: the panel marks it seen when the person opens it. */
export const isOver = (run: Pick<TenantRun, 'status'>): boolean =>
  run.status !== 'running' && run.status !== 'waiting';

/**
 * What an agent's cost reads as on its card (LOR-724): `final` once the agent ended and reported one, `live` while it runs
 * and reports one so far, `none` when it reports none (an agent that does not report a cost is "none", never zero: `live` says
 * whether it still runs, so the card can say "yet"). A cost of zero the agent did report is a cost.
 */
export type RunCost =
  | { kind: 'final'; costUsd: number }
  | { kind: 'live'; costUsd: number }
  | { kind: 'none'; live: boolean };

const reported = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function runCost(run: Pick<TenantRun, 'status' | 'usage' | 'liveUsage'>): RunCost {
  // An agent that ended has its usage on the record, even while an issue run stays "running" until its PR merges.
  const final = reported(run.usage?.costUsd);
  if (final != null) {
    return { kind: 'final', costUsd: final };
  }
  if (isOver(run)) {
    return { kind: 'none', live: false };
  }
  const live = reported(run.liveUsage?.costUsd);
  return live != null ? { kind: 'live', costUsd: live } : { kind: 'none', live: true };
}

/** The one state a conversation shows in the sidebar, the most urgent: an agent that waits, else one that works,
 * else one that ended and was not opened. `null` when there is nothing to show. */
export function urgentState(
  counts: Pick<TenantRunCounts, 'live' | 'waiting' | 'unseenEnded'> | null | undefined,
): 'waiting' | 'running' | 'finished' | null {
  if (counts == null) {
    return null;
  }
  if (counts.waiting > 0) {
    return 'waiting';
  }
  if (counts.live > 0) {
    return 'running';
  }
  return counts.unseenEnded > 0 ? 'finished' : null;
}

/** How many agents the sidebar's second line counts: the ones going and the ones that ended unopened. */
export const agentTotal = (counts: Pick<TenantRunCounts, 'live' | 'unseenEnded'>): number =>
  counts.live + counts.unseenEnded;
