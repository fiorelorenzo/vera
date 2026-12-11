/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The transcript of ONE coding agent (LOR-716): header, the outcome card of an assignment that ended (LOR-1051), the
 * assignment, then the rows of what the agent did, the question it waits on in place, and the row of named controls at
 * the end (LOR-1050). "Rivedi le modifiche" swaps the body for the whole branch's changes. Mounted by the panel shell (right panel on desktop, bottom
 * sheet under 768px) as `<RunTranscript runId run />`; it fills the height its parent gives it and owns its
 * own scroll. The log is read in pages and followed live (`useRunEvents`); the view draws only the newest
 * window of it and reveals older rows when the person scrolls up, so a long run never mounts thousands of rows.
 * Bottom-anchored while live unless the person scrolled up.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowLeft, GitPullRequest } from 'lucide-react';
import { Button } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TenantRun } from '~/hooks/useTenantRuns';
import TaskQuestion from '~/components/Chat/Input/TenantTasksTray/TaskQuestion';
import { formatElapsed } from '~/components/Chat/Input/TenantTasksTray/taskModel';
import {
  editsByFile,
  failureOf,
  foldHelpers,
  foldTranscript,
  groupBursts,
  reportOf,
  summarizeRun,
  type DisplayItem,
} from './transcriptModel';
import { BurstRow, ThoughtRow, ToolRow, TranscriptRow } from './TranscriptRows';
import HelperList from './HelperList';
import useRunEvents from './useRunEvents';
import useRunChanges from './useRunChanges';
import AgentMark from './AgentMark';
import AgentStatePill from './AgentStatePill';
import RunChangesView from './RunChanges';
import RunControls from './RunControls';
import RunOutcome, { PR_STATE, pullRequestOf } from './RunOutcome';
import { AGENT_NAME } from './agentModel';
import { formatWhen } from '~/utils';

/** What the transcript reads of a run. The panel shell passes its run record; every field but `identifier`,
 * `status` and `waitingOn` may be missing (a run the list does not know yet, an older dispatch). */
export type RunTranscriptRun = Pick<TenantRun, 'identifier' | 'status' | 'waitingOn'> &
  Partial<
    Pick<
      TenantRun,
      'kind' | 'subject' | 'repo' | 'report' | 'startedAt' | 'endedAt' | 'exitCode' | 'artifacts'
    >
  > & {
    branch?: string | null;
    /** The pull request the run opened, when the run record has it; else the final message's link is used. */
    prUrl?: string | null;
  };

/** Within this many pixels of the bottom counts as "at the bottom". */
const BOTTOM_THRESHOLD_PX = 32;
/** At the top this close, older rows are revealed. */
const TOP_THRESHOLD_PX = 48;
/** How many rows are drawn at first, and how many more each reveal adds. */
export const WINDOW_ROWS = 120;

function Header({
  run,
  onBack,
  subtitle,
}: {
  run: RunTranscriptRun;
  /** The view that replaced the log has a way back to it. */
  onBack?: () => void;
  /** What the header says under the agent instead of where and when it ran. */
  subtitle?: string;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const started = formatWhen(run.startedAt, i18n.language) || null;
  const duration =
    run.startedAt && run.endedAt
      ? formatElapsed(Date.parse(run.endedAt) - Date.parse(run.startedAt))
      : null;
  // A research works on no repo: its header says when and for how long, nothing else.
  const onRepo = run.kind !== 'research';
  const meta =
    subtitle ??
    [onRepo ? run.repo : null, onRepo ? run.branch : null, started, duration]
      .filter(Boolean)
      .join(' · ');
  return (
    <header className="border-border-light border-b px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {onBack != null && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={localize('com_ui_agent_changes_back')}
            onClick={onBack}
            className="-ml-1.5"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <AgentMark className="text-text-primary size-5" />
          <span className="text-text-primary text-sm font-semibold">{AGENT_NAME}</span>
        </span>
        <AgentStatePill state={run.status} />
      </div>
      {meta && <p className="text-text-secondary mt-1 mb-0 truncate text-xs">{meta}</p>}
    </header>
  );
}

function Assignment({ text, research }: { text: string; research: boolean }) {
  const localize = useLocalize();
  const heading = localize(
    research ? 'com_ui_agents_card_kind_research' : 'com_ui_agent_transcript_assignment',
  );
  return (
    <section className="border-border-light border-b px-4 py-3" aria-label={heading}>
      <h3 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
        {heading}
      </h3>
      <p className="text-text-primary mt-1 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
        {text}
      </p>
    </section>
  );
}

/** What the run published through its own channel (LOR-731): one link each to the Artifacts page. */
export function RunArtifacts({
  artifacts,
}: {
  artifacts: NonNullable<RunTranscriptRun['artifacts']>;
}) {
  const localize = useLocalize();
  const heading = localize('com_ui_agent_transcript_artifacts');
  return (
    <section
      className="border-border-light border-b px-4 py-3"
      aria-label={heading}
      data-testid="run-artifacts"
    >
      <h3 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
        {heading}
      </h3>
      <ul className="m-0 mt-1 list-none space-y-1 p-0">
        {artifacts.map((artifact) => (
          <li key={artifact.slug} className="min-w-0">
            <a
              href={`/artifacts/${encodeURIComponent(artifact.slug)}`}
              className="text-text-primary hover:text-text-secondary focus-visible:ring-ring-primary text-sm font-medium [overflow-wrap:anywhere] underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
            >
              {artifact.title || artifact.slug}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function renderItem(item: DisplayItem) {
  switch (item.kind) {
    case 'burst':
      return <BurstRow key={item.id} burst={item} />;
    case 'tool':
      return <ToolRow key={item.id} call={item} />;
    case 'thought':
      return <ThoughtRow key={item.id} thought={item} />;
    default:
      return <TranscriptRow key={item.id} item={item} />;
  }
}

export default function RunTranscript({
  runId,
  run,
  onRetried,
  onContinue,
}: {
  runId: string;
  run: RunTranscriptRun | null;
  /** A retry started a new assignment: the panel opens it. */
  onRetried?: (identifier: string) => void;
  /** "Continua da qui": writes a research's report into the composer. */
  onContinue?: (text: string) => void;
}) {
  const localize = useLocalize();
  const live = run?.status === 'running' || run?.status === 'waiting';
  const { events, status, retry } = useRunEvents(runId, live);
  const folded = useMemo(() => foldTranscript(events, { live }), [events, live]);
  // The agents the agent started inside the assignment (LOR-1116), from the same events.
  const helpers = useMemo(() => foldHelpers(events), [events]);
  const summary = useMemo(
    () => summarizeRun(folded.items, folded.ended, run?.prUrl, run?.report),
    [folded.items, folded.ended, run?.prUrl, run?.report],
  );
  const ended = !live && run != null;
  const research = run?.kind === 'research';
  const report = useMemo(() => reportOf(folded.items, run?.report), [folded.items, run?.report]);
  const failure = useMemo(
    () => failureOf(folded.items, folded.ended),
    [folded.items, folded.ended],
  );
  // A research's report is drawn whole in the outcome card, so its final message is not said a second time in the log.
  const display = useMemo(() => {
    const last = folded.items.findLastIndex((item) => item.kind === 'message' && item.final);
    const reportInCard = ended && research && run?.status === 'finished' && last >= 0;
    return groupBursts(
      reportInCard ? folded.items.filter((_, index) => index !== last) : folded.items,
    );
  }, [ended, research, run?.status, folded.items]);
  const [view, setView] = useState<'log' | 'changes'>('log');
  // What the head read of the branch and its pull request: asked once the assignment ended, for the outcome card and for the changes view.
  const changesQuery = useRunChanges(runId, ended && !research);
  const [windowRows, setWindowRows] = useState(WINDOW_ROWS);
  const [pinned, setPinned] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The height before older rows were revealed, to keep what the person reads where it was. */
  const anchorRef = useRef<number | null>(null);

  const hidden = Math.max(0, display.length - windowRows);
  const shown = hidden > 0 ? display.slice(hidden) : display;
  const waiting = live && run?.waitingOn != null;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    if (anchorRef.current != null) {
      el.scrollTop += el.scrollHeight - anchorRef.current;
      anchorRef.current = null;
    } else if (pinned && live) {
      el.scrollTop = el.scrollHeight;
    }
  }, [shown.length, events.length, pinned, live, windowRows, waiting]);

  // A live run opens at its end, where it is now. One that ended opens at its top, where the outcome is.
  const openedAtEnd = useRef(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && !openedAtEnd.current && status === 'ready') {
      if (live) {
        el.scrollTop = el.scrollHeight;
      }
      openedAtEnd.current = true;
    }
  }, [status, live]);

  const revealOlder = () => {
    const el = scrollRef.current;
    anchorRef.current = el ? el.scrollHeight : null;
    setWindowRows((n) => n + WINDOW_ROWS);
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX);
    if (el.scrollTop <= TOP_THRESHOLD_PX && hidden > 0 && anchorRef.current == null) {
      revealOlder();
    }
  };

  const backToLive = () => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setPinned(true);
  };

  const changesOpen = view === 'changes' && ended && !research;
  const pullRequest = pullRequestOf(changesQuery.data, run?.prUrl ?? summary.prUrl);
  const prState =
    pullRequest?.state == null
      ? null
      : PR_STATE[pullRequest.state === 'open' && pullRequest.draft ? 'draft' : pullRequest.state];

  return (
    <div
      className="bg-surface-primary text-text-primary flex h-full min-h-0 flex-col"
      data-testid="run-transcript"
    >
      {run && (
        <Header
          run={run}
          onBack={changesOpen ? () => setView('log') : undefined}
          subtitle={
            changesOpen
              ? localize('com_ui_agent_changes_title', {
                  0: changesQuery.data?.base ?? run.branch ?? '',
                })
              : undefined
          }
        />
      )}
      {changesOpen ? (
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="run-changes-view">
          <RunChangesView
            changes={changesQuery.data}
            loading={changesQuery.isLoading}
            failed={changesQuery.isError}
            logEdits={editsByFile(folded.items)}
          />
        </div>
      ) : (
        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            tabIndex={0}
            role="log"
            aria-live="off"
            aria-label={localize('com_ui_agent_transcript_label')}
            className="focus-visible:ring-ring-primary h-full overflow-y-auto focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          >
            {ended && status === 'ready' && run != null && (
              <RunOutcome
                run={run}
                summary={summary}
                report={report}
                failure={failure}
                ended={folded.ended}
                changes={changesQuery.data}
                onReview={() => setView('changes')}
                onContinue={(text) => onContinue?.(text)}
              />
            )}
            {run?.subject && <Assignment text={run.subject} research={run.kind === 'research'} />}
            {run?.artifacts != null && run.artifacts.length > 0 && (
              <RunArtifacts artifacts={run.artifacts} />
            )}
            <HelperList runId={runId} helpers={helpers} live={live} />
            <div className="space-y-1 px-2 py-3">
              {ended && display.length > 0 && (
                <h3 className="text-text-secondary px-2 text-xs font-semibold tracking-wide uppercase">
                  {localize('com_ui_agent_history')}
                </h3>
              )}
              {hidden > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mx-auto flex h-7 text-xs"
                  onClick={revealOlder}
                >
                  {localize('com_ui_agent_transcript_load_older', { 0: String(hidden) })}
                </Button>
              )}
              {status === 'loading' && (
                <div
                  className="text-text-secondary flex items-center gap-1.5 px-2 text-xs"
                  role="status"
                >
                  <InlineMark className="size-3" />
                  {localize('com_ui_agent_transcript_loading')}
                </div>
              )}
              {status === 'error' && (
                <div
                  className="text-status-error flex items-center gap-1.5 px-2 text-xs"
                  role="alert"
                >
                  {localize('com_ui_agent_transcript_error')}
                  <Button variant="outline" size="sm" className="h-7 text-xs" onClick={retry}>
                    {localize('com_ui_agent_transcript_retry')}
                  </Button>
                </div>
              )}
              {status === 'missing' && (
                <p className="text-text-secondary px-2 text-xs" role="status">
                  {localize('com_ui_agent_transcript_missing')}
                </p>
              )}
              {status === 'ready' && display.length === 0 && (
                <p className="text-text-secondary px-2 text-xs" role="status">
                  {localize('com_ui_agent_transcript_empty')}
                </p>
              )}
              {shown.map(renderItem)}
              {waiting && run && (
                <div className="px-2 pt-2">
                  {/* The run record the panel holds is the whole `TenantRun` the question reads. */}
                  <TaskQuestion run={run as TenantRun} />
                </div>
              )}
            </div>
          </div>
          {!pinned && live && (
            <Button
              variant="outline"
              size="sm"
              className="bg-surface-primary absolute right-3 bottom-3 h-8 gap-1.5 text-xs shadow-none"
              onClick={backToLive}
            >
              <ArrowDown className="size-3" aria-hidden="true" />
              {localize('com_ui_tenant_run_back_to_live')}
            </Button>
          )}
        </div>
      )}
      {run != null && !changesOpen && (
        <RunControls key={run.identifier} run={run} onRetried={onRetried} />
      )}
      {changesOpen && pullRequest != null && (
        <div
          className="border-border-light shrink-0 border-t px-4 py-3"
          data-testid="run-changes-foot"
        >
          <Button asChild variant="secondary">
            <a href={pullRequest.url} target="_blank" rel="noopener noreferrer">
              <GitPullRequest className="size-3.5" aria-hidden="true" />
              {localize('com_ui_agent_outcome_open_pr')}
              {prState != null && <span className="sr-only">{localize(prState.key)}</span>}
            </a>
          </Button>
        </div>
      )}
    </div>
  );
}
