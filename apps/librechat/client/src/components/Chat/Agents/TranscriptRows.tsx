/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The rows of a coding agent's transcript (LOR-716). One component per kind of row; the rules that decide
 * WHICH row (bursts, thought folding, the arithmetic) live in `transcriptModel.ts`. Colour is never the only
 * signal: a state carries an icon and a word, a diff line carries its sign.
 */
import { useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ClipboardList,
  Info,
  MessageSquareReply,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { InlineMark } from '~/components/Loading';
import { cn } from '~/utils';
import { formatElapsed } from '~/components/Chat/Input/TenantTasksTray/taskModel';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import AgentLoader from './AgentLoader';
import {
  computeLineDiff,
  diffStats,
  planProgress,
  trimContext,
  type BurstItem,
  type ContentBlock,
  type DiffLine,
  type PlanEntry,
  type ThoughtItem,
  type ToolItem,
  type TranscriptItem,
} from './transcriptModel';

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';
const fastColor =
  'motion-safe:transition-colors motion-safe:[transition-duration:var(--theme-motion-fast)]';
const enter =
  'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:[animation-duration:var(--theme-motion-normal)]';

/** Long outputs stay a bounded block: the transcript is for reading what happened, not for the whole build log. */
const OUTPUT_MAX_CHARS = 4000;
/** A diff longer than this opens clipped, with a way to show the rest. */
export const DIFF_CLIP_LINES = 12;

function Mark({ status }: { status: ToolItem['status'] }) {
  const localize = useLocalize();
  if (status === 'completed') {
    return (
      <Check
        className="text-status-success size-3.5 shrink-0"
        role="img"
        aria-label={localize('com_ui_tenant_tool_done')}
      />
    );
  }
  if (status === 'failed') {
    return (
      <X
        className="text-status-error size-3.5 shrink-0"
        role="img"
        aria-label={localize('com_ui_tenant_tool_failed')}
      />
    );
  }
  return (
    <span
      role="img"
      aria-label={localize('com_ui_tenant_tool_running')}
      className="inline-flex shrink-0"
    >
      <AgentLoader className="text-accent-primary size-3.5" />
    </span>
  );
}

function textOf(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    } else if (block.type === 'terminal' && block.output) {
      parts.push(block.output);
    }
  }
  const text = parts.join('\n').trim();
  return text.length > OUTPUT_MAX_CHARS ? `${text.slice(0, OUTPUT_MAX_CHARS)}…` : text;
}

function Output({ text, error }: { text: string; error?: boolean }) {
  if (!text) {
    return null;
  }
  return (
    <pre
      className={cn(
        'mt-1.5 max-h-60 overflow-auto rounded-md px-2 py-1.5 font-mono text-xs leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap',
        error
          ? 'bg-status-error-subtle text-text-primary'
          : 'bg-surface-secondary text-text-secondary',
      )}
    >
      {text}
    </pre>
  );
}

export function DiffView({ block }: { block: Extract<ContentBlock, { type: 'diff' }> }) {
  const localize = useLocalize();
  const [all, setAll] = useState(false);
  const lines = computeLineDiff(block.oldText, block.newText);
  const { added, removed } = diffStats(lines);
  const rows = trimContext(lines);
  const shown = all ? rows : rows.slice(0, DIFF_CLIP_LINES);
  const hidden = rows.length - shown.length;
  return (
    <div
      className="border-border-light mt-1.5 overflow-hidden rounded-md border"
      data-testid="transcript-diff"
    >
      <div className="bg-surface-secondary flex items-center justify-between gap-2 px-2 py-1 text-xs">
        <span className="text-text-primary min-w-0 truncate font-mono" title={block.path}>
          {block.path}
        </span>
        <span className="flex shrink-0 gap-1.5 font-mono font-medium">
          <span className="text-status-success">+{added}</span>
          <span className="text-status-error">-{removed}</span>
        </span>
      </div>
      <div
        // A scroll region has to take focus to be read without a pointer, and says what it is.
        tabIndex={0}
        role="region"
        aria-label={block.path}
        className={cn('overflow-x-auto font-mono text-xs leading-5', focusRing)}
      >
        {shown.map((line, index) =>
          line.kind === 'gap' ? (
            <div
              key={`gap-${index}`}
              className="bg-surface-secondary text-text-secondary px-2"
              aria-hidden="true"
            >
              …
            </div>
          ) : (
            <DiffRow key={index} line={line} />
          ),
        )}
      </div>
      {(hidden > 0 || all) && rows.length > DIFF_CLIP_LINES && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className={cn(
            'border-border-light bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary w-full border-t px-2 py-1 text-left text-xs font-medium',
            fastColor,
            focusRing,
          )}
        >
          {all
            ? localize('com_ui_agent_transcript_diff_less')
            : localize('com_ui_agent_transcript_diff_more', { 0: String(hidden) })}
        </button>
      )}
    </div>
  );
}

export function DiffRow({ line }: { line: DiffLine }) {
  const sign = { added: '+', removed: '-', context: ' ' }[line.kind];
  return (
    <div
      className={cn(
        'flex min-w-max',
        line.kind === 'added' && 'bg-status-success-subtle',
        line.kind === 'removed' && 'bg-status-error-subtle',
      )}
      data-diff-kind={line.kind}
    >
      <span
        className="text-text-secondary w-8 shrink-0 px-1 text-right select-none"
        aria-hidden="true"
      >
        {line.oldLine ?? ''}
      </span>
      <span
        className="text-text-secondary w-8 shrink-0 px-1 text-right select-none"
        aria-hidden="true"
      >
        {line.newLine ?? ''}
      </span>
      <span className="w-4 shrink-0 text-center select-none" aria-hidden="true">
        {sign}
      </span>
      <span className="text-text-primary pr-2 whitespace-pre">{line.text || ' '}</span>
    </div>
  );
}

export function ToolRow({ call }: { call: ToolItem }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const diffs = call.content.filter(
    (block): block is Extract<ContentBlock, { type: 'diff' }> => block.type === 'diff',
  );
  const text = textOf(call.content);
  const failed = call.status === 'failed';
  const running = call.status === 'pending' || call.status === 'in_progress';
  // Failed and running calls, and diffs, are open and have no toggle: each has to be seen. A completed call rests collapsed.
  const forced = failed || running || diffs.length > 0;
  const expanded = forced || open;
  const detail = call.input && call.input !== call.title ? call.input : null;
  /** Some agents title a call with the whole script it runs: a screen reader gets its first line, cut at 120 characters. */
  const spokenTitle = (title: string) => {
    const first = title.split('\n', 1)[0].trim();
    return first.length > 120 ? `${first.slice(0, 119)}…` : first;
  };
  const head = (
    <>
      <Mark status={call.status} />
      <span className="min-w-0 flex-1 truncate text-left" title={call.title}>
        {call.title}
      </span>
      {!forced &&
        (open ? (
          <ChevronDown className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        ))}
    </>
  );
  return (
    <div
      className={cn('rounded-md px-2 py-1.5 text-xs', failed && 'bg-status-error-subtle', enter)}
      data-testid="transcript-tool"
      data-status={call.status}
    >
      {forced ? (
        <div className="flex items-center gap-1.5">{head}</div>
      ) : (
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${spokenTitle(call.title)}. ${localize(open ? 'com_ui_agent_transcript_hide_details' : 'com_ui_agent_transcript_show_details')}`}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            'hover:text-text-primary flex w-full items-center gap-1.5 rounded-sm',
            fastColor,
            focusRing,
          )}
        >
          {head}
        </button>
      )}
      {expanded && (
        <div className="pl-5">
          {detail && (
            <div className="text-text-secondary mt-1 font-mono [overflow-wrap:anywhere]">
              {detail}
            </div>
          )}
          {diffs.map((block, index) => (
            <DiffView key={`${block.path}:${index}`} block={block} />
          ))}
          <Output text={text} error={failed} />
        </div>
      )}
    </div>
  );
}

const KIND_KEY: Record<string, [TranslationKeys, TranslationKeys]> = {
  read: ['com_ui_agent_transcript_burst_read_other', 'com_ui_agent_transcript_burst_read_one'],
  search: [
    'com_ui_agent_transcript_burst_search_other',
    'com_ui_agent_transcript_burst_search_one',
  ],
  execute: [
    'com_ui_agent_transcript_burst_execute_other',
    'com_ui_agent_transcript_burst_execute_one',
  ],
  edit: ['com_ui_agent_transcript_burst_edit_other', 'com_ui_agent_transcript_burst_edit_one'],
};
const OTHER_KEY: [TranslationKeys, TranslationKeys] = [
  'com_ui_agent_transcript_burst_misc_other',
  'com_ui_agent_transcript_burst_misc_one',
];

/** "7 reads", "3 commands": the counts of a folded burst, in the order the kinds first appeared. */
export function useBurstLabel() {
  const localize = useLocalize();
  return (counts: BurstItem['counts']) => {
    // Kinds this transcript has no word for ("fetch", "think") share one "calls" count.
    const merged = new Map<string, number>();
    for (const { toolKind, count } of counts) {
      const key = KIND_KEY[toolKind] ? toolKind : 'other';
      merged.set(key, (merged.get(key) ?? 0) + count);
    }
    return [...merged]
      .map(([kind, count]) => {
        const [many, one] = KIND_KEY[kind] ?? OTHER_KEY;
        return localize(count === 1 ? one : many, { 0: String(count) });
      })
      .join(', ');
  };
}

const NAMES_SHOWN = 3;

export function BurstRow({ burst }: { burst: BurstItem }) {
  const localize = useLocalize();
  const label = useBurstLabel();
  const [open, setOpen] = useState(false);
  const shown = burst.names.slice(0, NAMES_SHOWN);
  const more = burst.names.length - shown.length;
  return (
    <div
      className={cn('bg-surface-secondary rounded-md px-2 py-1.5 text-xs', enter)}
      data-testid="transcript-burst"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${label(burst.counts)}. ${localize(open ? 'com_ui_agent_transcript_burst_hide' : 'com_ui_agent_transcript_burst_show', { 0: String(burst.calls.length) })}`}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'hover:text-text-primary flex w-full items-center gap-1.5 rounded-sm text-left',
          fastColor,
          focusRing,
        )}
      >
        <Check className="text-status-success size-3.5 shrink-0" aria-hidden="true" />
        <span className="text-text-primary shrink-0 font-medium">{label(burst.counts)}</span>
        <span className="text-text-secondary min-w-0 flex-1 truncate font-mono">
          {shown.join(', ')}
          {more > 0 ? ` +${more}` : ''}
        </span>
        {open ? (
          <ChevronDown className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        )}
      </button>
      {open && (
        <div className="mt-1 space-y-0.5">
          {burst.calls.map((call) => (
            <ToolRow key={call.id} call={call} />
          ))}
        </div>
      )}
    </div>
  );
}

export function ThoughtRow({ thought }: { thought: ThoughtItem }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  if (thought.thinking) {
    return (
      <div
        className={cn('px-2 py-1.5 text-xs', enter)}
        data-testid="transcript-thought"
        data-thinking="true"
      >
        <div className="text-text-secondary flex items-center gap-1.5">
          <InlineMark className="size-3.5" />
          <span className="font-medium">{localize('com_ui_agent_transcript_thinking')}</span>
        </div>
        <p className="text-text-secondary mt-1 pl-5 [overflow-wrap:anywhere] whitespace-pre-wrap italic">
          {thought.text}
        </p>
      </div>
    );
  }
  /** A thought streamed in one burst has no real duration: "Thought for 0 s" reads as an error, so under a second the
   *  row says only that the agent thought. */
  const label =
    thought.durationMs == null || thought.durationMs < 1000
      ? localize('com_ui_agent_transcript_thought')
      : localize('com_ui_agent_transcript_thought_for', { 0: formatElapsed(thought.durationMs) });
  return (
    <div className="px-2 py-1.5 text-xs" data-testid="transcript-thought" data-thinking="false">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'text-text-secondary hover:text-text-primary flex items-center gap-1.5 rounded-sm',
          fastColor,
          focusRing,
        )}
      >
        <Brain className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="font-medium">{label}</span>
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
      </button>
      {open && (
        <p className="text-text-secondary mt-1 pl-5 [overflow-wrap:anywhere] whitespace-pre-wrap italic">
          {thought.text}
        </p>
      )}
    </div>
  );
}

function PlanMark({ status }: { status: PlanEntry['status'] }) {
  if (status === 'completed') {
    return <Check className="text-status-success mt-0.5 size-3.5 shrink-0" aria-hidden="true" />;
  }
  if (status === 'in_progress') {
    return <AgentLoader className="text-accent-primary mt-0.5 size-3.5" />;
  }
  return (
    <span
      className="border-border-medium mt-1 size-2.5 shrink-0 rounded-full border"
      aria-hidden="true"
    />
  );
}

export function PlanRow({ entries }: { entries: PlanEntry[] }) {
  const localize = useLocalize();
  const { done, total } = planProgress(entries);
  return (
    <section
      aria-label={localize('com_ui_tenant_task_plan')}
      className={cn('border-border-light rounded-md border px-3 py-2 text-xs', enter)}
      data-testid="transcript-plan"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-text-primary font-semibold">
          {localize('com_ui_tenant_task_plan')}
        </span>
        <span className="text-text-secondary">
          {localize('com_ui_agent_transcript_plan_progress', { 0: String(done), 1: String(total) })}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label={localize('com_ui_agent_transcript_plan_progress', {
          0: String(done),
          1: String(total),
        })}
        className="bg-surface-tertiary mt-1.5 h-1 overflow-hidden rounded-full"
      >
        <div
          className={cn(
            'bg-accent-primary h-full rounded-full motion-safe:transition-[width]',
            'motion-safe:[transition-duration:var(--theme-motion-normal)]',
          )}
          style={{ width: total === 0 ? '0%' : `${(done / total) * 100}%` }}
        />
      </div>
      <ul className="mt-2 space-y-1">
        {entries.map((entry, index) => (
          <li key={index} className="flex items-start gap-1.5">
            <PlanMark status={entry.status} />
            <span
              className={cn(
                '[overflow-wrap:anywhere]',
                entry.status === 'completed' && 'text-text-secondary line-through',
              )}
            >
              {entry.content}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function TranscriptRow({ item }: { item: Exclude<TranscriptItem, ToolItem | ThoughtItem> }) {
  const localize = useLocalize();
  switch (item.kind) {
    case 'message':
      return (
        <div
          className={cn(
            'markdown prose message-content dark:prose-invert light text-text-primary max-w-none min-w-0 px-2 py-1 text-sm [overflow-wrap:anywhere]',
            '[&_img]:max-w-full [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto',
          )}
          data-testid="transcript-message"
        >
          {/* Agent text is untrusted. MarkdownLite has no rehype-raw, so raw HTML
           *  is not turned into elements. No code execution: a task panel has no
           *  message context to run code against. */}
          <MarkdownLite content={item.text} codeExecution={false} />
        </div>
      );
    case 'user':
      return (
        <p
          className="text-text-secondary px-2 py-1 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
          data-testid="transcript-message"
        >
          {item.text}
        </p>
      );
    case 'person':
      return (
        <div
          className="bg-surface-secondary mx-2 my-1 rounded-lg px-3 py-2"
          data-testid="transcript-person"
        >
          <p className="text-text-secondary m-0 text-xs font-medium">
            {item.to === 'agent'
              ? localize('com_ui_agent_person_to_agent')
              : localize('com_ui_agent_person_to_helper', { 0: item.to })}
          </p>
          <p className="text-text-primary m-0 mt-0.5 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
            {item.text}
          </p>
        </div>
      );
    case 'plan-proposal':
      return (
        <div
          className="text-text-secondary flex items-start gap-1.5 px-2 py-1.5 text-xs"
          data-testid="transcript-plan-proposal"
          data-status={item.status}
        >
          <ClipboardList
            className={cn(
              'mt-0.5 size-3.5 shrink-0',
              item.status === 'approved' ? 'text-status-success' : 'text-status-warning',
            )}
            aria-hidden="true"
          />
          <span className="[overflow-wrap:anywhere]">
            {localize(`com_ui_agent_plan_row_${item.status}` as TranslationKeys, {
              0: item.title || localize('com_ui_agent_plan_untitled'),
            })}
            {item.status === 'refine' && item.feedback != null && (
              <span className="text-text-primary mt-0.5 block whitespace-pre-wrap">
                {item.feedback}
              </span>
            )}
          </span>
        </div>
      );
    case 'ask':
      return (
        <div
          className="text-text-secondary flex items-start gap-1.5 px-2 py-1.5 text-xs"
          data-testid="transcript-ask"
          data-status={item.status}
        >
          <MessageSquareReply
            className={cn(
              'mt-0.5 size-3.5 shrink-0',
              item.status === 'answered' ? 'text-status-success' : 'text-status-warning',
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {localize(`com_ui_agent_ask_row_${item.status}` as TranslationKeys)}
            {item.status === 'asked' && item.text !== '' && (
              <span className="text-text-primary mt-0.5 block whitespace-pre-wrap">
                {item.text}
              </span>
            )}
            {item.answers != null && item.status === 'answered' && (
              <span className="text-text-primary mt-0.5 block whitespace-pre-wrap">
                {item.answers}
              </span>
            )}
          </span>
        </div>
      );
    case 'plan':
      return <PlanRow entries={item.entries} />;
    case 'permission':
      return (
        <div
          className="text-text-secondary flex items-start gap-1.5 px-2 py-1.5 text-xs"
          data-testid="transcript-permission"
        >
          <CircleHelp className="text-status-warning mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="[overflow-wrap:anywhere]">
            {localize('com_ui_agent_transcript_permission', { 0: item.title })}
            {item.outcome != null && ` (${item.outcome})`}
          </span>
        </div>
      );
    case 'notice':
      return (
        <div
          className={cn(
            'flex items-start gap-1.5 rounded-md px-2 py-1.5 text-xs [overflow-wrap:anywhere]',
            item.severity === 'error'
              ? 'bg-status-error-subtle text-text-primary'
              : 'text-text-secondary',
          )}
          data-testid="transcript-notice"
        >
          {item.severity === 'error' ? (
            <TriangleAlert
              className="text-status-error mt-0.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>{item.text}</span>
        </div>
      );
    case 'truncated':
      return (
        <div
          role="note"
          className="border-status-warning-border bg-status-warning-subtle text-text-primary flex items-start gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-xs"
          data-testid="transcript-truncated"
        >
          <TriangleAlert
            className="text-status-warning mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{localize('com_ui_agent_transcript_truncated')}</span>
        </div>
      );
    default:
      return null;
  }
}
