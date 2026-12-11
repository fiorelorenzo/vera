import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import { CopyButton } from '@librechat/chat/components';
import type { TStartupConfig } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useUpdates } from '~/components/TenantSettings/useUpdates';
import { useLocalize } from '~/hooks';

const UNKNOWN_PLACEHOLDER = '—';

function formatBuildDate(raw: string | null | undefined): string {
  if (!raw) {
    return UNKNOWN_PLACEHOLDER;
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return raw;
  }
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}

function buildDiagnosticsBlob(
  version: string | null,
  buildInfo: TStartupConfig['buildInfo'] | undefined,
): string {
  const lines: string[] = [
    `Version: ${version ?? UNKNOWN_PLACEHOLDER}`,
    `Commit: ${buildInfo?.commit ?? UNKNOWN_PLACEHOLDER}`,
    `Branch: ${buildInfo?.branch ?? UNKNOWN_PLACEHOLDER}`,
    `Build date: ${formatBuildDate(buildInfo?.buildDate)}`,
    `User agent: ${typeof navigator !== 'undefined' ? navigator.userAgent : UNKNOWN_PLACEHOLDER}`,
  ];
  return lines.join('\n');
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
      <dt className="text-text-secondary">{label}</dt>
      <dd className="text-text-primary text-end font-mono text-xs break-all">{value}</dd>
    </div>
  );
}

function About() {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const [isCopied, setIsCopied] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const buildInfo = startupConfig?.buildInfo;
  /**
   * The installation's release, as Aggiornamenti reports it, never the version of the stock app underneath. Only an administrator may ask the
   * service, so for everyone else the row is left out rather than showing a number that is not the product's.
   */
  const { data: updates } = useUpdates(true);
  const version = updates?.running?.version ?? null;

  const diagnosticsBlob = useMemo(
    () => buildDiagnosticsBlob(version, buildInfo),
    [version, buildInfo],
  );

  useEffect(
    () => () => {
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
    },
    [],
  );

  const handleCopy = useCallback(() => {
    const succeeded = copy(diagnosticsBlob, { format: 'text/plain' });
    if (!succeeded) {
      return;
    }
    setIsCopied(true);
    if (copyResetTimerRef.current) {
      clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = setTimeout(() => setIsCopied(false), 2000);
  }, [diagnosticsBlob]);

  return (
    <div className="text-text-primary flex flex-col text-sm">
      <dl className="divide-border-light flex flex-col divide-y">
        {version ? <Row label={localize('com_nav_about_version')} value={version} /> : null}
        {buildInfo?.commitShort ? (
          <Row label={localize('com_nav_about_commit')} value={buildInfo.commitShort} />
        ) : null}
        {buildInfo?.branch ? (
          <Row label={localize('com_nav_about_branch')} value={buildInfo.branch} />
        ) : null}
        {buildInfo?.buildDate ? (
          <Row
            label={localize('com_nav_about_build_date')}
            value={formatBuildDate(buildInfo.buildDate)}
          />
        ) : null}
      </dl>

      <div className="border-border-light mt-4 flex flex-col items-start gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="text-text-secondary min-w-0 flex-1 text-xs">
          {localize('com_nav_about_diagnostics_description')}
        </p>
        <CopyButton
          isCopied={isCopied}
          onClick={handleCopy}
          label={localize('com_nav_about_diagnostics_copy')}
          className="border-border-light bg-surface-secondary text-text-primary hover:bg-surface-tertiary ms-0 shrink-0 gap-2 self-start rounded-lg border px-3 py-1.5 text-xs font-medium sm:self-auto"
        />
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {isCopied ? localize('com_ui_copied') : ''}
        </span>
      </div>
    </div>
  );
}

export default memo(About);
