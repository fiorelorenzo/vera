/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The helpers an assignment started (LOR-1116): when the agent fans a job out to several agents of its own (omp's `task` call), each
 * one is a row here while it runs, in the order omp numbered them: its kind, what it is doing, what it has cost, its state, and, once it
 * ended, what it said. While the assignment goes the person can write to a helper that is working (it takes the message as its user) or
 * stop it; stopping one leaves the agent and the other helpers going. Both go through the head's own routes
 * (`useTenantRunActions`), never through the model. The rows come from the run's own events (`foldHelpers`), so a phone and a desktop
 * read the same list; the list is one column at every width, with each row's actions under its words, so it never needs a side scroll.
 */
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, ChevronDown, ChevronRight, Pencil, Square, TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { TenantRunActionError, useTenantRunActions } from '~/hooks/useTenantRuns';
import { formatElapsed, formatUsage } from '~/components/Chat/Input/TenantTasksTray/taskModel';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import AgentStatePill from './AgentStatePill';
import type { AgentState } from './agentModel';
import type { HelperView } from './transcriptModel';

/** A helper's own state as the panel's one set of state words. */
export const HELPER_STATE: Record<HelperView['status'], AgentState> = {
  running: 'running',
  completed: 'finished',
  failed: 'failed',
  aborted: 'stopped',
};

const ERROR_KEY: Record<string, TranslationKeys> = {
  'not-found': 'com_ui_agent_helper_error_gone',
  'not-live': 'com_ui_agent_helper_error_gone',
  refused: 'com_ui_agent_helper_error_refused',
  unreachable: 'com_ui_agent_helper_error_unreachable',
};

/** The sentence under a helper's name: what it is doing now, or, when it ended, what it was asked. */
const lineOf = (helper: HelperView): string | null =>
  helper.status === 'running' ? helper.doing : helper.task;

function HelperRow({
  runId,
  helper,
  actionable,
}: {
  runId: string;
  helper: HelperView;
  /** The assignment is going: a helper that works can be written to and stopped. */
  actionable: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { subagentMessage, subagentStop } = useTenantRunActions();
  const fieldId = useId();
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<'send' | 'stop' | null>(null);
  const [stopRequested, setStopRequested] = useState(false);
  const [sent, setSent] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKeys | null>(null);
  const [open, setOpen] = useState(false);

  const working = helper.status === 'running';
  const name = helper.description ?? helper.task ?? localize('com_ui_agent_helper_untitled');
  const doing = lineOf(helper);
  const cost =
    helper.costUsd == null ? null : formatUsage({ costUsd: helper.costUsd }, i18n.language);
  const meta = [
    helper.agent,
    helper.toolCount != null && helper.toolCount > 0
      ? localize('com_ui_agent_helper_calls', { 0: String(helper.toolCount) })
      : null,
    helper.durationMs != null && helper.durationMs >= 1000
      ? formatElapsed(helper.durationMs)
      : null,
    cost,
  ].filter((part): part is string => part != null);

  const attempt = async (which: 'send' | 'stop', call: () => Promise<void>) => {
    setPending(which);
    setErrorKey(null);
    try {
      await call();
      return true;
    } catch (error) {
      setErrorKey(
        (error instanceof TenantRunActionError ? ERROR_KEY[error.code] : undefined) ??
          'com_ui_agent_helper_error_generic',
      );
      return false;
    } finally {
      setPending(null);
    }
  };

  const onStop = async () => {
    if (await attempt('stop', () => subagentStop(runId, helper.id))) {
      setStopRequested(true);
      setWriting(false);
    }
  };

  const onSend = async () => {
    const text = note.trim();
    if (text === '') {
      return;
    }
    if (await attempt('send', () => subagentMessage(runId, helper.id, text))) {
      setNote('');
      setWriting(false);
      setSent(true);
    }
  };

  return (
    <li
      className="border-border-light space-y-2 rounded-lg border px-3 py-2.5"
      data-testid="helper-row"
      data-helper={helper.id}
      data-state={helper.status}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-text-primary m-0 min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
          {name}
        </p>
        <AgentStatePill
          state={stopRequested && working ? 'stopped' : HELPER_STATE[helper.status]}
        />
      </div>
      {doing != null && (
        <p
          className="text-text-secondary m-0 line-clamp-2 text-xs [overflow-wrap:anywhere]"
          data-testid="helper-doing"
        >
          {doing}
        </p>
      )}
      <p
        className="text-text-secondary m-0 text-xs [overflow-wrap:anywhere]"
        data-testid="helper-meta"
      >
        {meta.join(' · ')}
      </p>

      {helper.result != null && (
        <div>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="text-text-secondary hover:text-text-primary focus-visible:ring-ring-primary inline-flex min-h-8 items-center gap-1 rounded-md text-xs font-medium focus-visible:ring-2 focus-visible:outline-none"
          >
            {open ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
            {localize('com_ui_agent_helper_result')}
          </button>
          {open && (
            <div
              className="markdown prose message-content dark:prose-invert light text-text-primary mt-1 max-h-64 max-w-none min-w-0 overflow-y-auto text-sm [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto"
              data-testid="helper-result"
            >
              {/* The helper's text is untrusted: MarkdownLite turns no raw HTML into elements. */}
              <MarkdownLite content={helper.result} codeExecution={false} />
            </div>
          )}
        </div>
      )}

      {actionable && working && (
        <div data-testid="helper-actions">
          {writing ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void onSend();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setWriting(false);
                }
              }}
            >
              <label htmlFor={fieldId} className="sr-only">
                {localize('com_ui_agent_helper_write_label')}
              </label>
              <input
                id={fieldId}
                type="text"
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                value={note}
                maxLength={4000}
                disabled={pending === 'send'}
                onChange={(event) => setNote(event.target.value)}
                placeholder={localize('com_ui_agent_helper_write_placeholder')}
                className="border-border-medium bg-surface-primary text-text-primary placeholder:text-text-secondary focus-visible:ring-ring-primary h-11 min-w-0 flex-1 rounded-lg border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none"
              />
              <Button
                type="submit"
                variant="approve"
                size="icon"
                loading={pending === 'send'}
                disabled={note.trim() === ''}
                aria-label={localize('com_ui_agent_helper_write_send')}
                className="size-11 shrink-0"
              >
                <ArrowUp className="size-4" aria-hidden="true" />
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={pending != null || stopRequested}
                onClick={() => setWriting(true)}
                className="h-11 md:h-9"
              >
                <Pencil className="size-3.5" aria-hidden="true" />
                {localize('com_ui_agent_helper_write')}
              </Button>
              <Button
                type="button"
                variant="reject"
                loading={pending === 'stop'}
                disabled={stopRequested}
                aria-label={localize('com_ui_agent_helper_stop_label', { 0: name })}
                onClick={() => void onStop()}
                className="h-11 md:h-9"
              >
                <Square className="size-3.5 fill-current" aria-hidden="true" />
                {localize(
                  stopRequested ? 'com_ui_agent_helper_stopping' : 'com_ui_agent_helper_stop',
                )}
              </Button>
              {sent && (
                <span className="text-text-secondary text-xs" role="status">
                  {localize('com_ui_agent_helper_write_sent')}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {errorKey != null && (
        <p
          className="text-status-error m-0 flex items-start gap-1.5 text-xs"
          role="alert"
          data-testid="helper-error"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{localize(errorKey)}</span>
        </p>
      )}
    </li>
  );
}

/** The helpers of one assignment, or nothing when it started none. */
export default function HelperList({
  runId,
  helpers,
  live,
}: {
  runId: string;
  helpers: readonly HelperView[];
  /** The assignment is going: its working helpers can be written to and stopped. */
  live: boolean;
}) {
  const localize = useLocalize();
  if (helpers.length === 0) {
    return null;
  }
  const heading = localize('com_ui_agent_helpers');
  const working = helpers.filter((helper) => helper.status === 'running').length;
  return (
    <section
      className="border-border-light border-b px-4 py-3"
      aria-label={heading}
      data-testid="run-helpers"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
          {heading}
        </h3>
        <p className="text-text-secondary m-0 text-xs" data-testid="helpers-summary">
          {localize('com_ui_agent_helpers_summary', {
            0: String(working),
            1: String(helpers.length),
          })}
        </p>
      </div>
      <ul className="m-0 mt-2 list-none space-y-2 p-0">
        {helpers.map((helper) => (
          <HelperRow key={helper.id} runId={runId} helper={helper} actionable={live} />
        ))}
      </ul>
    </section>
  );
}
