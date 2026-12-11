/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The launch card (LOR-713): what the message shows when the assistant hands an assignment to a coding agent. It is
 * drawn under the call row of a start tool (`dispatch_issue`, `dispatch_repo_task`, `dispatch_research`), from that call's
 * `structuredContent` (or, for an older message, the identifier its text names), and from the moment this
 * conversation's agent list has the run, from the run's live state: the card follows the agent from "Starting up" to
 * "Finished" without a second message. The agent's logo and name, what it was given ("Assignment", or "Research", which
 * has no repo, branch or pull request line), a state pill, the title, where it works, one live line and "Open", which
 * opens the transcript in the right panel. An icon and its text are always `gap-1.5` apart.
 *
 * It draws only what this conversation owns: a start whose conversation is another one is not drawn. The card is a
 * flat surface on the theme's surface radius, a `border-light` hairline that turns `status-warning-border` while the
 * agent waits for the person. Motion is behind `prefers-reduced-motion: no-preference`.
 */
import { useContext, useMemo } from 'react';
import { Clock, Coins, GitBranch, FolderGit2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Constants } from 'librechat-data-provider';
import { ChatContext } from '~/Providers/ChatContext';
import { useLocalize } from '~/hooks';
import { toTenantRun } from '~/hooks/useTenantRuns';
import { hasAgentsScope, useConversationRunsIndex } from '~/hooks/useTenantRunPanel';
import { cn, formatUsd, formatWhen } from '~/utils';
import AgentStatePill from './AgentStatePill';
import { openAgentRun } from './agentBus';
import AgentMark from './AgentMark';
import { AGENT_NAME, AGENT_STATE } from './agentModel';
import { cardView, kindOfStartTool, seedFromOutput, seedFromStructured } from './launchModel';
import { useStructuredResult } from './StructuredResults';

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

export default function AgentLaunchCard({
  callId,
  output,
  toolName,
}: {
  /** The tool call's id: the key of its `structuredContent`. */
  callId?: string;
  /** The mounted name of the start tool: what a result that names no kind falls back on (`research_mcp_dispatch`). */
  toolName?: string;
  /** The call's text result, the seed of a message saved before the head carried `structuredContent`. */
  output?: string | null;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const structured = useStructuredResult(callId);
  const seed = useMemo(
    () => seedFromStructured(structured) ?? seedFromOutput(output),
    [structured, output],
  );
  const chatConversationId = useContext(ChatContext)?.conversation?.conversationId;
  const isNewChat = chatConversationId === Constants.NEW_CONVO;
  // The conversation this card belongs to: the open one, or, while the very first message of a new chat streams
  // (the chat is still `new`), the one the start tool recorded. Outside a chat (a shared link) there is none.
  const recorded = isNewChat ? (seed?.conversationId ?? null) : null;
  const scope = hasAgentsScope(chatConversationId) ? chatConversationId : recorded;
  const { data, fetchStatus } = useConversationRunsIndex(scope);
  const run = useMemo(() => {
    const found = data?.find((r) => r.identifier.toLowerCase() === seed?.identifier.toLowerCase());
    return found != null ? toTenantRun(found) : null;
  }, [data, seed?.identifier]);

  if (seed == null) {
    return null;
  }
  // A start that was made in another conversation (a copied or forked thread) is never shown here.
  if (
    hasAgentsScope(chatConversationId) &&
    seed.conversationId != null &&
    seed.conversationId !== chatConversationId
  ) {
    return null;
  }

  const view = cardView(seed, run, fetchStatus === 'idle', kindOfStartTool(toolName));
  const style = AGENT_STATE[view.state];
  const waiting = view.state === 'waiting';
  const name = AGENT_NAME;
  const when = formatWhen(view.endedAt ?? view.startedAt, i18n.language) || null;
  const lineText = localize(view.line.key, { 0: view.line.arg ?? '' });
  const research = view.kind === 'research';
  // What the agent says it cost: its number while it runs and when it ends, else that it reported none (never a zero).
  const costText = (() => {
    const cost = view.cost;
    if (cost == null) {
      return null;
    }
    if (cost.kind === 'none') {
      return localize(
        cost.live ? 'com_ui_agents_card_cost_none_live' : 'com_ui_agents_card_cost_none',
      );
    }
    return localize(
      cost.kind === 'live' ? 'com_ui_agents_card_cost_live' : 'com_ui_agents_card_cost',
      { 0: formatUsd(cost.costUsd, i18n.language) },
    );
  })();
  // The line's own icon: the question mark of a wait, the loader of a live agent, nothing for an agent that is over.
  const LineIcon = waiting || view.state === 'running' ? style.icon : null;

  return (
    <article
      aria-label={localize(
        research ? 'com_ui_agents_card_label_research' : 'com_ui_agents_card_label',
        { 0: name },
      )}
      data-testid="agent-launch-card"
      data-state={view.state}
      data-source={view.source}
      className={cn(
        'rounded-theme-surface bg-surface-primary mt-2 flex max-w-xl flex-col gap-2 border px-3.5 py-3',
        'motion-safe:duration-theme-fast motion-safe:transition-colors',
        'motion-safe:duration-theme-normal motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1',
        waiting ? 'border-status-warning-border' : 'border-border-light',
      )}
    >
      <header className="flex items-center gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <AgentMark className="text-text-primary size-5" />
          <span className="text-text-primary min-w-0 truncate text-sm font-semibold">{name}</span>
          <span className="text-text-secondary shrink-0 text-xs">
            <span aria-hidden="true">· </span>
            {localize(research ? 'com_ui_agents_card_kind_research' : 'com_ui_agents_card_kind')}
          </span>
        </div>
        <AgentStatePill state={view.state} className="ml-auto" />
      </header>
      <p
        data-testid="agent-launch-title"
        className="text-text-primary m-0 text-sm leading-snug font-semibold [overflow-wrap:anywhere]"
      >
        {view.title}
      </p>
      {(view.repo != null || view.branch != null || when != null || costText != null) && (
        <p className="text-text-secondary m-0 flex flex-wrap gap-x-3.5 gap-y-1 text-xs">
          {view.repo != null && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
              <code className="min-w-0 [overflow-wrap:anywhere]">{view.repo}</code>
            </span>
          )}
          {view.branch != null && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
              <code className="min-w-0 [overflow-wrap:anywhere]">{view.branch}</code>
            </span>
          )}
          {when != null && (
            <span className="inline-flex items-center gap-1.5">
              <Clock className="size-3.5 shrink-0" aria-hidden="true" />
              {localize(
                view.endedAt != null ? 'com_ui_agents_card_ended' : 'com_ui_agents_card_started',
                { 0: when },
              )}
            </span>
          )}
          {costText != null && (
            <span
              data-testid="agent-launch-cost"
              data-cost={view.cost?.kind}
              className="inline-flex items-center gap-1.5"
            >
              <Coins className="size-3.5 shrink-0" aria-hidden="true" />
              {costText}
            </span>
          )}
        </p>
      )}
      <div
        data-testid="agent-launch-line"
        className={cn(
          'flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs',
          'motion-safe:duration-theme-fast motion-safe:transition-colors',
          waiting
            ? 'border-status-warning-border bg-status-warning-subtle text-status-warning'
            : 'border-border-light bg-surface-secondary text-text-secondary',
        )}
      >
        {LineIcon != null && (
          <LineIcon
            className={cn('size-3.5 shrink-0', view.state === 'running' && style.text)}
            aria-hidden="true"
          />
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">{lineText}</span>
      </div>
      {view.canOpen && (
        <footer className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => openAgentRun(view.identifier)}
            aria-label={localize('com_ui_agents_card_open_label', { 0: name })}
            data-testid="agent-launch-open"
            className={cn(
              'rounded-theme-control border-border-medium bg-surface-primary text-text-primary h-8 border px-3.5 text-sm font-medium',
              'hover:bg-surface-hover motion-safe:duration-theme-fast motion-safe:transition-colors',
              FOCUS_RING,
            )}
          >
            {localize('com_ui_agents_card_open')}
          </button>
        </footer>
      )}
    </article>
  );
}
