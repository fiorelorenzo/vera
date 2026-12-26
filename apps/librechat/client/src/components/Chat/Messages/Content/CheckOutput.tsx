/**
 * TENANT-ONLY. Under a project's check (`repo_check`): the command, the commit it ran on and when, why there is no verdict when there
 * is none or what a pass was short of, and the end of what it printed. The row above says how it ended. The output is a repository's own
 * text, shown as text.
 */
import { useTranslation } from 'react-i18next';
import type { CodeCheck } from '~/utils/codeCalls';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const REASONS: Record<string, TranslationKeys> = {
  docker: 'com_ui_repo_check_docker',
  database: 'com_ui_repo_check_database',
  runtime: 'com_ui_repo_check_runtime',
  program: 'com_ui_repo_check_program',
  network: 'com_ui_repo_check_network',
  time: 'com_ui_repo_check_time',
  memory: 'com_ui_repo_check_memory',
  disk: 'com_ui_repo_check_disk',
  run: 'com_ui_repo_check_run',
  setup: 'com_ui_repo_check_setup',
  copy: 'com_ui_repo_check_copy',
};

export default function CheckOutput({ check }: { check: CodeCheck }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const when = new Date(check.at);
  const reason = check.reason ? REASONS[check.reason.kind] : undefined;
  return (
    <div
      data-testid="code-check"
      className="border-border-light my-2 w-full min-w-0 rounded-lg border px-3 py-2"
    >
      <code className="text-text-primary block text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
        {check.command}
      </code>
      <p className="text-text-secondary mt-0.5 text-xs [overflow-wrap:anywhere]">
        {`${check.repository}@${check.commit.slice(0, 7)} · `}
        {!Number.isNaN(when.getTime()) && (
          <>
            <time dateTime={check.at}>
              {when.toLocaleString(i18n.language, {
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>
            {' · '}
          </>
        )}
        {`${check.seconds} s`}
      </p>
      {reason && (
        <p className="text-text-primary mt-1 text-sm">
          {localize(reason, { 0: check.reason?.program ?? '' })}
          {typeof check.reason?.detail === 'string' && (
            <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">
              {check.reason.detail}
            </span>
          )}
        </p>
      )}
      {check.tail === '' ? (
        <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_repo_check_silent')}</p>
      ) : (
        <pre
          /* A long line scrolls sideways, so the keyboard must be able to reach it. */
          tabIndex={0}
          role="region"
          aria-label={localize('com_ui_repo_check_output', { 0: check.command })}
          className="bg-surface-secondary text-text-secondary focus-visible:ring-ring-primary mt-2 max-h-56 overflow-auto rounded-md p-2 font-mono text-xs focus-visible:ring-2 focus-visible:outline-none"
        >
          {check.tail}
        </pre>
      )}
    </div>
  );
}
