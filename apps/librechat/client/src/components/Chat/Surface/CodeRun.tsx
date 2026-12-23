/**
 * TENANT-ONLY. `vera.CodeRun`: a delegated card's run, read from Vera Code's service while it is on screen. The surface names the card; all of
 * what is shown comes from the service for the person looking. Stopping names the run on screen, and a run that has changed since is left alone.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { CardActions, CardButton, CardChip, CardFacts } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';
import type { CodeRunView } from '~/hooks/useCodeCards';
import { useCodeRun } from '~/hooks/useCodeCards';
import { resolveText } from 'librechat-data-provider';
import { useSurface } from './context';
import type { NodeProps } from './context';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils';

const STATE: Record<CodeRunView['state'], { key: TranslationKeys; chip: CardState }> = {
  queued: { key: 'com_ui_code_state_queued', chip: 'waiting' },
  running: { key: 'com_ui_code_state_running', chip: 'working' },
  delivering: { key: 'com_ui_code_state_delivering', chip: 'working' },
  'waiting-for-you': { key: 'com_ui_code_state_waiting', chip: 'waiting' },
  done: { key: 'com_ui_code_state_done', chip: 'done' },
};

/** Whether the element is on screen; true where that cannot be told. */
function useOnScreen() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const element = ref.current;
    if (element == null || typeof IntersectionObserver === 'undefined') {
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, visible };
}

export function CodeRun({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  const localize = useLocalize();
  const card = resolveText(component.card, data, scope);
  const { ref, visible } = useOnScreen();
  const { run, failed, loading, stop } = useCodeRun(card, visible);
  const [outcome, setOutcome] = useState<'stopped' | 'stale' | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);
  const titleId = useId();

  const press = async (seen: string) => {
    setBusy(true);
    setOutcome(await stop(seen));
    setBusy(false);
  };
  const facts = run
    ? (
        [
          ['com_ui_code_fact_project', run.project],
          [
            'com_ui_code_fact_runner',
            run.machine ?? run.runner?.slice(run.runner.lastIndexOf('/') + 1),
          ],
          ['com_ui_code_fact_delivery', run.delivery],
          [
            'com_ui_code_fact_finished',
            run.finishedAt && formatWhen(run.finishedAt, document.documentElement.lang),
          ],
        ] as const
      ).flatMap(([label, value]) => (value ? [{ key: label, label: localize(label), value }] : []))
    : [];
  const note: TranslationKeys | null =
    (outcome === 'stale' && 'com_ui_code_stale') ||
    (outcome === 'failed' && 'com_ui_code_stop_failed') ||
    (outcome === 'stopped' && 'com_ui_code_stopped') ||
    (failed && 'com_ui_code_unreachable') ||
    (run === null && 'com_ui_code_gone') ||
    null;

  return (
    <div ref={ref} className="flex flex-col gap-2" data-testid="code-run">
      <div className="flex items-center justify-between gap-2">
        <span
          id={titleId}
          className="text-text-primary text-base font-semibold [overflow-wrap:anywhere]"
        >
          {run?.title ?? card}
          {run?.title != null && (
            <span className="text-text-secondary ml-2 text-xs font-normal">{card}</span>
          )}
        </span>
        {run ? (
          <CardChip state={STATE[run.state].chip} label={localize(STATE[run.state].key)} />
        ) : null}
      </div>
      {loading ? <p className="text-text-secondary text-sm">{localize('com_ui_loading')}</p> : null}
      {run?.runAsks ? (
        <p className="text-text-primary text-sm whitespace-pre-wrap">{run.runAsks}</p>
      ) : null}
      {run?.waits ? (
        <p
          className="text-text-secondary text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
          data-testid="code-run-waits"
        >
          {run.waits}
        </p>
      ) : null}
      {facts.length > 0 ? <CardFacts facts={facts} testId="code-run-facts" /> : null}
      {note ? (
        <p role="status" className="text-text-secondary text-sm" data-testid="code-run-note">
          {localize(note)}
        </p>
      ) : null}
      {run && (run.canStop || run.pullRequest?.startsWith('https://')) ? (
        <CardActions labelledBy={titleId}>
          {run.pullRequest?.startsWith('https://') ? (
            <CardButton
              intent="secondary"
              onClick={() => window.open(run.pullRequest, '_blank', 'noopener,noreferrer')}
              data-testid="code-run-open"
            >
              {localize('com_ui_code_open_pr')}
            </CardButton>
          ) : null}
          {run.canStop ? (
            <CardButton
              intent="destructive"
              loading={busy}
              onClick={() => void press(run.run)}
              data-testid="code-run-stop"
            >
              {localize('com_ui_code_stop')}
            </CardButton>
          ) : null}
        </CardActions>
      ) : null}
    </div>
  );
}
