/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The chips over the composer (LOR-714): one `rounded-full` chip per agent of THIS conversation that is going, waits for
 * the person, or ended and was not opened yet; what waits comes first. A chip is the agent's logo and name, then its
 * state's icon and word in the state's colour (`Ti aspetta`, `Al lavoro`, `Finito`, `Non riuscito`): colour, icon and
 * text, never colour alone; every icon is `gap-1.5` from its text. A waiting chip has the warning fill and rings ONCE
 * when it starts to wait (never a loop); an agent that ended unopened carries a small accent dot. A tap opens the transcript in the right panel (a sheet on a phone),
 * a second tap on the open one closes it. The chips wrap and replace the old tray's single global pill; a run of
 * another conversation is never here (`useConversationRuns` reads this conversation's own agents).
 *
 * Mounted once, in the primary composer (`ChatForm.tsx`), as the first child of the `relative` block that wraps the
 * composer surface. A chip enters over `--theme-motion-normal` (fade and a small rise) and leaves the same way, only
 * under `prefers-reduced-motion: no-preference`; a screen reader hears one sentence when an agent starts to wait.
 */
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import useExitingItems from '~/components/RightPanel/useExitingItems';
import { agentChipId } from '~/components/RightPanel/ids';
import { useLocalize } from '~/hooks';
import { useDispatchEnabled } from '~/hooks/useTenantRunPanel';
import { useConversationRuns } from '~/hooks/useTenantRuns';
import type { TenantRun } from '~/hooks/useTenantRuns';
import store from '~/store';
import { cn } from '~/utils';
import AgentMark from './AgentMark';
import { openAgentRun } from './agentBus';
import { AGENT_NAME, AGENT_STATE, isOver, runTitle } from './agentModel';

/** How long the one ring lasts, how long the live region keeps its sentence, and how long a leaving chip fades. */
const RING_MS = 1000;
const ANNOUNCE_MS = 6000;
const EXIT_MS = 200;

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

export default function AgentChips({ conversationId }: { conversationId: string }) {
  const localize = useLocalize();
  const dispatchEnabled = useDispatchEnabled();
  const slot = useOptionalRightPanel();
  // Read where it is needed (the exit delay), not subscribed: a chip that leaves while the preference flips is not worth a listener.
  const reduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const panel = useRecoilValue(store.rightPanel);
  const setPanel = useSetRecoilState(store.rightPanel);
  const openRun = useRecoilValue(store.agentPanelRun);
  const shownRun = panel === 'tasks' ? openRun : null;
  // The run on screen stays among the chips while its panel is open, even once opening it marked it read.
  const { chips, isLoading, dismissRun } = useConversationRuns(conversationId, shownRun);
  const listed = useExitingItems(chips, (run) => run.identifier, reduced ? 0 : EXIT_MS);
  const [ringing, setRinging] = useState<ReadonlySet<string>>(new Set());
  const [announcement, setAnnouncement] = useState('');

  // An agent that starts to wait: one ring on its chip and one sentence for a screen reader. What the first list HAS
  // (not the empty one before it loaded) is the baseline, not news.
  const waitedBefore = useRef<ReadonlySet<string> | null>(null);
  // Another conversation starts its own baseline.
  useEffect(() => {
    waitedBefore.current = null;
  }, [conversationId]);
  useEffect(() => {
    if (isLoading) {
      return;
    }
    const waitingNow = new Set(
      chips.filter((run) => run.status === 'waiting').map((run) => run.identifier),
    );
    const before = waitedBefore.current;
    waitedBefore.current = waitingNow;
    if (before == null) {
      return;
    }
    const fresh = [...waitingNow].filter((id) => !before.has(id));
    if (fresh.length > 0) {
      setRinging((current) => new Set([...current, ...fresh]));
      setAnnouncement(localize('com_ui_agents_waiting_announce'));
    }
  }, [isLoading, chips, localize]);
  useEffect(() => {
    if (ringing.size === 0) {
      return undefined;
    }
    const timer = window.setTimeout(() => setRinging(new Set()), RING_MS);
    return () => window.clearTimeout(timer);
  }, [ringing]);
  useEffect(() => {
    if (announcement === '') {
      return undefined;
    }
    const timer = window.setTimeout(() => setAnnouncement(''), ANNOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [announcement]);

  // A tenant with no dispatch layer has no agents: nothing to show, nothing to announce (its reads are never made
  // either, `useConversationRunsIndex`).
  if (!dispatchEnabled || slot == null) {
    return null;
  }

  // Every chip reads the same agent: with more than one chip, the title tells them apart.
  const showTitle = chips.length > 1;

  const renderChip = (run: TenantRun, leaving: boolean) => {
    const style = AGENT_STATE[run.status];
    const Icon = style.icon;
    const state = localize(style.key);
    const open = !leaving && run.identifier.toLowerCase() === shownRun?.toLowerCase();
    const waiting = run.status === 'waiting';
    const unopened = isOver(run) && !run.seen;
    const title = runTitle(run);
    return (
      <li
        key={run.identifier}
        data-leaving={leaving ? 'true' : undefined}
        aria-hidden={leaving ? 'true' : undefined}
        inert={leaving ? '' : undefined}
        data-testid="agent-chip-item"
        className={cn(
          'relative flex h-8 max-w-full items-center rounded-full border',
          'motion-safe:duration-theme-normal motion-safe:transition-[opacity,transform,background-color,border-color]',
          waiting
            ? cn(style.subtle, open && 'border-status-warning')
            : cn('border-border-medium bg-surface-primary', open && 'bg-surface-active'),
          leaving
            ? 'pointer-events-none opacity-0 motion-safe:translate-y-1'
            : 'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1',
        )}
      >
        {ringing.has(run.identifier) && (
          <span
            aria-hidden="true"
            data-testid="agent-chip-ring"
            className="border-status-warning-border pointer-events-none absolute -inset-px rounded-full border motion-safe:animate-[ping_1s_cubic-bezier(0,0,0.2,1)_1] motion-reduce:hidden"
          />
        )}
        <button
          id={agentChipId(run.identifier)}
          type="button"
          onClick={() => {
            if (open) {
              setPanel(null);
              return;
            }
            openAgentRun(run.identifier);
          }}
          aria-pressed={open}
          aria-label={localize('com_ui_agents_chip_label', {
            0: showTitle ? `${AGENT_NAME}, ${title}` : AGENT_NAME,
            1: state,
          })}
          title={title}
          data-testid="agent-chip"
          data-agent={run.identifier}
          data-state={run.status}
          className={cn(
            'text-text-primary flex h-full min-w-0 items-center gap-2 rounded-full pl-2.5 text-sm font-medium',
            unopened ? 'pr-1.5' : 'pr-2.5',
            'hover:bg-surface-hover motion-safe:duration-theme-fast motion-safe:transition-colors',
            FOCUS_RING,
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AgentMark className="size-4" />
            <span className="min-w-0 truncate">{AGENT_NAME}</span>
          </span>
          {showTitle && (
            <span className="text-text-secondary max-w-32 min-w-0 truncate text-xs font-normal">
              {title}
            </span>
          )}
          <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-xs', style.text)}>
            <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            {state}
          </span>
          {unopened && (
            <span
              data-testid="agent-chip-unopened"
              className={cn('size-2 shrink-0 rounded-full', style.dot)}
            >
              <span className="sr-only">{localize('com_ui_agents_chip_unopened')}</span>
            </span>
          )}
        </button>
        {unopened && !leaving && (
          <button
            type="button"
            onClick={() => void dismissRun(run.identifier).catch(() => undefined)}
            aria-label={localize('com_ui_agents_chip_clear', { 0: title })}
            data-testid="agent-chip-clear"
            className={cn(
              'text-text-tertiary mr-1 grid size-6 shrink-0 place-items-center rounded-full',
              'hover:bg-surface-hover hover:text-text-primary motion-safe:duration-theme-fast motion-safe:transition-colors',
              FOCUS_RING,
            )}
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </li>
    );
  };

  return (
    <>
      {listed.length > 0 && (
        <ul
          aria-label={localize('com_ui_agents_chips_label')}
          data-testid="agent-chips"
          className="relative z-10 m-0 mb-1.5 flex w-full list-none flex-wrap gap-2 p-0"
        >
          {listed.map(({ item, leaving }) => renderChip(item, leaving))}
        </ul>
      )}
      <div role="status" aria-live="polite" className="sr-only" data-testid="agent-chips-live">
        {announcement}
      </div>
    </>
  );
}
