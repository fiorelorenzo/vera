/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The row of named controls at the end of an assignment's transcript (LOR-1050, docs/design/DECISIONS.md, 2026-12-01): each shown
 * only when it applies and each an action on a run the person owns, sent through the head's signed routes (`useTenantRunActions`),
 * never through the model.
 *
 *   going or waiting   `Ferma l'incarico` (a red outline, one tap, no dialog) and `Scrivi all'agente` (opens a one-line field)
 *   failed, stopped   `Riprova` (the same request again as a new assignment; the person's own stop is offered it too, LOR-1145)
 *   finished           nothing
 *
 * A pending button shows the small V mark and keeps its width. After a stop the agent needs a few seconds to end its turn: the
 * row says so and holds the two buttons off until the run's own state changes, so a second tap never races the first.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUp, Pencil, RotateCcw, Square, TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { TenantRunActionError, useTenantRunActions } from '~/hooks/useTenantRuns';
import type { TenantRun } from '~/hooks/useTenantRuns';

/** How long "Inviato all'agente" stays after a note landed. */
const SENT_MS = 4000;

/** What a refused action says, by the reason the head gave. Anything not listed is the generic line. */
const ERROR_KEY: Partial<Record<string, TranslationKeys>> = {
  'not-found': 'com_ui_agent_action_error_gone',
  'not-live': 'com_ui_agent_action_error_gone',
  'not-running': 'com_ui_agent_action_error_gone',
  starting: 'com_ui_agent_action_error_starting',
  'already-retried': 'com_ui_agent_action_error_already',
  refused: 'com_ui_agent_action_error_refused',
  unreachable: 'com_ui_tenant_task_error_unreachable',
};

type Pending = 'stop' | 'send' | 'retry' | null;

/** The controls a run's state allows: what the row draws, decided apart from how it draws it. */
export function controlsOf(status: TenantRun['status']): {
  stop: boolean;
  write: boolean;
  retry: boolean;
} {
  const live = status === 'running' || status === 'waiting';
  return { stop: live, write: live, retry: status === 'failed' || status === 'stopped' };
}

export default function RunControls({
  run,
  onRetried,
}: {
  run: Pick<TenantRun, 'identifier' | 'status'>;
  /** The new assignment a retry started: the panel opens it. */
  onRetried?: (identifier: string) => void;
}) {
  const localize = useLocalize();
  const { stop, message, retry } = useTenantRunActions();
  const fieldId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [stopRequested, setStopRequested] = useState(false);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKeys | null>(null);

  const allowed = controlsOf(run.status);

  useEffect(() => {
    if (writing) {
      input.current?.focus();
    }
  }, [writing]);

  useEffect(() => {
    if (!sent) {
      return undefined;
    }
    const timer = window.setTimeout(() => setSent(false), SENT_MS);
    return () => window.clearTimeout(timer);
  }, [sent]);

  if (!allowed.stop && !allowed.write && !allowed.retry) {
    return null;
  }

  const attempt = async (which: Exclude<Pending, null>, call: () => Promise<void>) => {
    setPending(which);
    setErrorKey(null);
    try {
      await call();
      return true;
    } catch (error) {
      setErrorKey(
        (error instanceof TenantRunActionError ? ERROR_KEY[error.code] : undefined) ??
          'com_ui_tenant_task_error_generic',
      );
      return false;
    } finally {
      setPending(null);
    }
  };

  const onStop = async () => {
    if (await attempt('stop', () => stop(run.identifier))) {
      setStopRequested(true);
      setWriting(false);
    }
  };

  const onSend = async () => {
    const text = note.trim();
    if (text === '') {
      return;
    }
    if (await attempt('send', () => message(run.identifier, text))) {
      setNote('');
      setWriting(false);
      setSent(true);
    }
  };

  const onRetry = async () => {
    await attempt('retry', async () => {
      const started = await retry(run.identifier);
      onRetried?.(started);
    });
  };

  const stopping = pending === 'stop' || stopRequested;
  const busy = pending != null || stopRequested;

  return (
    <div
      role="group"
      aria-label={localize('com_ui_agent_controls_label')}
      data-testid="run-controls"
      className="border-border-light bg-surface-primary shrink-0 border-t px-4 py-3"
    >
      {writing && allowed.write ? (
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
            {localize('com_ui_agent_write_label')}
          </label>
          <input
            ref={input}
            id={fieldId}
            type="text"
            value={note}
            maxLength={4000}
            disabled={pending === 'send'}
            onChange={(event) => setNote(event.target.value)}
            placeholder={localize('com_ui_agent_write_placeholder')}
            className="border-border-medium bg-surface-primary text-text-primary placeholder:text-text-secondary focus-visible:ring-ring-primary h-10 min-w-0 flex-1 rounded-lg border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none max-md:h-11"
          />
          <Button
            type="submit"
            variant="approve"
            size="icon"
            loading={pending === 'send'}
            disabled={note.trim() === ''}
            aria-label={localize('com_ui_agent_write_send')}
            className="shrink-0 max-md:size-11"
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={pending === 'send'}
            onClick={() => setWriting(false)}
            className="shrink-0 max-md:h-11"
          >
            {localize('com_ui_agent_write_close')}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {allowed.stop && (
            <Button
              type="button"
              variant="reject"
              loading={stopping}
              disabled={stopRequested}
              onClick={() => void onStop()}
              className="max-md:h-11"
            >
              <Square className="size-3.5 fill-current" aria-hidden="true" />
              {localize(stopping ? 'com_ui_agent_stopping' : 'com_ui_agent_stop')}
            </Button>
          )}
          {allowed.write && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setWriting(true)}
              className="max-md:h-11"
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              {localize('com_ui_agent_write')}
            </Button>
          )}
          {allowed.retry && (
            <Button
              type="button"
              variant="primary"
              loading={pending === 'retry'}
              onClick={() => void onRetry()}
              className="max-md:h-11"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {localize('com_ui_agent_retry')}
            </Button>
          )}
          {stopRequested && (
            <span className="text-text-secondary text-xs" role="status">
              {localize('com_ui_agent_stopping_note')}
            </span>
          )}
          {sent && !stopRequested && (
            <span className="text-text-secondary text-xs" role="status">
              {localize('com_ui_agent_write_sent')}
            </span>
          )}
        </div>
      )}
      {errorKey != null && (
        <p
          className="text-status-error mt-2 flex items-start gap-1.5 text-xs"
          role="alert"
          data-testid="run-controls-error"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{localize(errorKey)}</span>
        </p>
      )}
    </div>
  );
}
