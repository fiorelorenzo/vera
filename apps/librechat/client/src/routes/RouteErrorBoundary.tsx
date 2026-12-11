/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What a real crash shows (LOR-1060): its own page, with no sidebar (it may be what broke), one sentence, `Ricarica`, and the
 * error's message folded under "Details for support" with a copy button. Never a stack trace on screen, never a log download.
 * An unknown address is not a crash: it lands on `NotFound`.
 */
import { useEffect, useState } from 'react';
import { useRouteError } from 'react-router-dom';
import { Button } from '@librechat/client';
import { MarkGlyph } from '~/components/Loading/Loading';
import { onClientLogsStarted, reportBoundaryError } from '~/lib/rum/logs';
import useStaleAssetRecovery from '~/lib/assets/useRecovery';
import { isChunkLoadError } from '~/lib/assets/recovery';
import Updating from '~/components/System/Updating';
import { useLocalize } from '~/hooks';

export default function RouteErrorBoundary() {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const routeError = useRouteError();
  const updating = useStaleAssetRecovery(routeError);
  const error = (routeError ?? {}) as { message?: string; status?: number; statusText?: string };

  useEffect(() => {
    const report = () => reportBoundaryError('route', routeError, isChunkLoadError(routeError));
    report();
    return onClientLogsStarted(report);
  }, [routeError]);
  const message =
    [error?.status, error?.statusText, error?.message]
      .filter((v) => v != null && v !== '')
      .join(' ') || localize('com_error_crash_unknown');

  const copy = async () => {
    await navigator.clipboard.writeText(message);
    setCopied(true);
  };

  if (updating) {
    return <Updating />;
  }

  return (
    <main
      role="alert"
      data-testid="crash-page"
      className="bg-presentation text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-10"
    >
      <div className="flex w-full max-w-md flex-col items-center gap-5 text-center">
        <MarkGlyph still className="text-text-tertiary size-10" />
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">
            {localize('com_error_crash_title')}
          </h1>
          <p className="text-text-secondary text-sm">{localize('com_error_crash_body')}</p>
        </div>
        <Button variant="default" onClick={() => window.location.reload()}>
          {localize('com_error_reload')}
        </Button>
        <details className="border-border-light w-full rounded-lg border text-left">
          <summary className="text-text-primary cursor-pointer px-4 py-3 text-sm font-medium">
            {localize('com_error_support_details')}
          </summary>
          <div className="border-border-light flex flex-col gap-3 border-t p-4">
            <pre
              data-testid="crash-message"
              className="text-text-secondary font-mono text-xs break-words whitespace-pre-wrap"
            >
              {message}
            </pre>
            <Button variant="outline" size="sm" className="self-start" onClick={copy}>
              {copied ? localize('com_ui_copied') : localize('com_ui_copy')}
            </Button>
          </div>
        </details>
      </div>
    </main>
  );
}
