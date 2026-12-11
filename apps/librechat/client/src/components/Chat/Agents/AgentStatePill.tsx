/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * One state of one agent as a pill: the state's icon, its word, its colour pair. Colour is never the only carrier: the
 * icon and the word say the same, and a working agent's icon is the agent loader (`AgentLoader`, still under
 * `prefers-reduced-motion: reduce`).
 */
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { AGENT_STATE } from './agentModel';
import type { AgentState } from './agentModel';

export default function AgentStatePill({
  state,
  className,
}: {
  state: AgentState;
  className?: string;
}) {
  const localize = useLocalize();
  const style = AGENT_STATE[state];
  const Icon = style.icon;
  return (
    <span
      data-testid="agent-state-pill"
      data-state={state}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border py-0.5 pr-2 pl-1.5 text-xs leading-none font-medium whitespace-nowrap',
        'motion-safe:duration-theme-fast motion-safe:transition-colors',
        style.pill,
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {localize(style.key)}
    </span>
  );
}
