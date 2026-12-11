/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The outcome card at the top of an assignment that ended (LOR-1051, docs/design/DECISIONS.md, 2026-12-01): how it went as colour, icon
 * and words, how long and what it cost, then what the person does next, before any of the log:
 *
 *   code, finished   the agent's own summary, the files it changed, `Rivedi le modifiche` (the whole branch's diff by file) and the
 *                    pull request with its state and `Apri la PR`
 *   code, failed     why, in the agent's words; the pull request and the changes still open, so nothing it did is hidden
 *   research         the report, rendered, with `Copia` and `Continua da qui`
 *   stopped          that it was stopped before the end, and what it had changed so far
 *
 * The pull request's state (open, draft, merged, closed) and the branch's files are what the head's route read (`useRunChanges`); until
 * they arrive, or when they cannot, the card shows what the agent's own log recorded and never a state it does not know.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Copy,
  CornerDownRight,
  Eye,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import type { StatusTone } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import type { TenantRun } from '~/hooks/useTenantRuns';
import { formatElapsed, formatUsage } from '~/components/Chat/Input/TenantTasksTray/taskModel';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { cn } from '~/utils';
import { AGENT_STATE } from './agentModel';
import { firstParagraph, type RunEndInfo, type RunSummary } from './transcriptModel';
import type { RunChanges, RunPullRequest } from './useRunChanges';

const COPIED_MS = 2000;

/** A pull request's state as the badge draws it: the words, the icon and the tone. A state the host did not tell is not drawn. */
export const PR_STATE: Record<
  'open' | 'draft' | 'merged' | 'closed',
  { key: TranslationKeys; icon: LucideIcon; tone: StatusTone }
> = {
  open: { key: 'com_ui_agent_pr_open', icon: GitPullRequest, tone: 'info' },
  draft: { key: 'com_ui_agent_pr_draft', icon: GitPullRequestDraft, tone: 'neutral' },
  merged: { key: 'com_ui_agent_pr_merged', icon: GitMerge, tone: 'success' },
  closed: { key: 'com_ui_agent_pr_closed', icon: GitPullRequestClosed, tone: 'neutral' },
};

/** The number a pull request's address ends in, or null when it is not one. */
const prNumberOf = (url: string): number | null => {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? Number(match[1]) : null;
};

/** The pull request to show: the host's answer, else the address the run's own record or log carries (no state then). */
export function pullRequestOf(
  changes: RunChanges | undefined,
  fallbackUrl: string | null,
): RunPullRequest | null {
  if (changes?.pullRequest != null) {
    return changes.pullRequest;
  }
  if (fallbackUrl == null) {
    return null;
  }
  return { number: prNumberOf(fallbackUrl), url: fallbackUrl, state: null, draft: false };
}

function PullRequestRow({ pullRequest }: { pullRequest: RunPullRequest }) {
  const localize = useLocalize();
  const number = pullRequest.number ?? prNumberOf(pullRequest.url);
  const label = number != null ? `#${number}` : '';
  const state =
    pullRequest.state == null
      ? null
      : PR_STATE[pullRequest.state === 'open' && pullRequest.draft ? 'draft' : pullRequest.state];
  return (
    <div
      className="text-text-primary flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm"
      data-testid="run-outcome-pr"
    >
      <GitPullRequest className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
      <span className="font-medium">
        {localize('com_ui_agent_outcome_pr', { 0: label }).trim()}
      </span>
      {state != null && (
        <StatusBadge
          tone={state.tone}
          icon={state.icon}
          label={localize(state.key)}
          data-testid="run-outcome-pr-state"
        />
      )}
      <Button asChild variant="secondary" size="sm" className="ml-auto">
        <a
          href={pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={localize('com_ui_agent_transcript_open_pr', { 0: label })}
        >
          {localize('com_ui_agent_outcome_open_pr')}
        </a>
      </Button>
    </div>
  );
}

export default function RunOutcome({
  run,
  summary,
  report,
  failure,
  ended,
  changes,
  onReview,
  onContinue,
}: {
  run: Pick<TenantRun, 'status'> &
    Partial<Pick<TenantRun, 'kind' | 'startedAt' | 'endedAt' | 'prUrl'>>;
  /** What the agent's own log adds up to: the files it edited, the cost it ended with, a pull request link it wrote. */
  summary: RunSummary;
  /** The agent's last word, in markdown. */
  report: string | null;
  /** Why it did not finish, in its words. */
  failure: string | null;
  ended: RunEndInfo | null;
  /** What the head read of the branch and its pull request; undefined while it is being asked. */
  changes: RunChanges | undefined;
  onReview: () => void;
  /** Writes the report into the composer so the person goes on from it. */
  onContinue: (text: string) => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const state = run.status === 'failed' || run.status === 'stopped' ? run.status : 'finished';
  const style = AGENT_STATE[state];
  const Icon = style.icon;
  const research = run.kind === 'research';

  const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
  const finished = run.endedAt ? Date.parse(run.endedAt) : NaN;
  const durationMs =
    !Number.isNaN(started) && !Number.isNaN(finished) ? finished - started : ended?.durationMs;
  const cost =
    summary.costUsd == null
      ? localize('com_ui_agent_outcome_cost_none')
      : formatUsage({ costUsd: summary.costUsd }, i18n.language);
  const spent = [durationMs != null ? formatElapsed(durationMs) : null, cost]
    .filter(Boolean)
    .join(' · ');

  // The branch's own files when git could read them, else the edits the agent's log recorded.
  const fromBranch = changes?.ok === true && changes.files.length > 0;
  const files = fromBranch
    ? changes.files
    : summary.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed }));
  const added = files.reduce((sum, f) => sum + f.added, 0);
  const removed = files.reduce((sum, f) => sum + f.removed, 0);
  const pullRequest = research ? null : pullRequestOf(changes, run.prUrl ?? summary.prUrl);

  const gist = report != null && !research ? firstParagraph(report) : '';
  let line: React.ReactNode = null;
  if (state === 'failed') {
    line = failure ?? localize('com_ui_agents_card_line_failed');
  } else if (state === 'stopped') {
    line = localize('com_ui_agents_card_line_stopped');
  } else if (!research && gist !== '') {
    line = gist;
  }

  const copy = () => {
    if (report == null) {
      return;
    }
    void navigator.clipboard?.writeText(report).then(() => setCopied(true));
  };

  return (
    <section
      aria-label={localize('com_ui_agent_outcome_label')}
      data-testid="run-outcome"
      data-state={state}
      className={cn(
        'mx-4 mt-3 flex flex-col gap-2.5 rounded-[var(--theme-surface-radius)] border p-3',
        state === 'failed'
          ? 'border-status-error-border bg-status-error-subtle'
          : 'border-border-light bg-surface-secondary',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span
          className={cn('inline-flex items-center gap-1.5 text-sm font-semibold', style.text)}
          data-testid="run-outcome-state"
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {localize(style.key)}
        </span>
        <span className="text-text-secondary text-xs" data-testid="run-outcome-spent">
          {spent}
        </span>
      </div>

      {research && report != null && (
        <div
          className="markdown prose message-content dark:prose-invert light border-border-light bg-surface-primary text-text-primary max-w-none min-w-0 rounded-md border px-3 py-2 text-sm [overflow-wrap:anywhere] [&_img]:max-w-full [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto"
          data-testid="run-outcome-report"
        >
          {/* The agent's text is untrusted: MarkdownLite turns no raw HTML into elements. */}
          <MarkdownLite content={report} codeExecution={false} />
        </div>
      )}

      {line != null && (
        <p
          className={cn(
            'text-text-primary m-0 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap',
            state === 'finished' && 'line-clamp-4',
          )}
          data-testid="run-outcome-line"
        >
          {line}
        </p>
      )}

      {!research && files.length > 0 && (
        <p
          className="text-text-secondary m-0 flex flex-wrap items-center gap-x-2 text-xs"
          data-testid="run-outcome-files"
        >
          <span>
            {localize(
              files.length === 1
                ? 'com_ui_agent_outcome_files_one'
                : 'com_ui_agent_outcome_files_other',
              { 0: String(files.length) },
            )}
          </span>
          <span className="font-mono font-medium">
            <span className="text-status-success">+{added}</span>{' '}
            <span className="text-status-error">-{removed}</span>
          </span>
        </p>
      )}

      {!research && files.length > 0 && (
        <div>
          <Button type="button" variant="secondary" size="sm" onClick={onReview}>
            <Eye className="size-3.5" aria-hidden="true" />
            {localize('com_ui_agent_outcome_review')}
          </Button>
        </div>
      )}

      {pullRequest != null && <PullRequestRow pullRequest={pullRequest} />}

      {research && report != null && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={copy}>
            {copied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
            {localize(copied ? 'com_ui_agent_report_copied' : 'com_ui_agent_report_copy')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              onContinue(`${localize('com_ui_agent_report_continue_intro')}\n\n${report}`)
            }
          >
            <CornerDownRight className="size-3.5" aria-hidden="true" />
            {localize('com_ui_agent_report_continue')}
          </Button>
        </div>
      )}
    </section>
  );
}
