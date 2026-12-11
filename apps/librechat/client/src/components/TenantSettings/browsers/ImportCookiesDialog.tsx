import { useEffect, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import type { CookieImportResult, CookiePreview } from '../useBrowsers';
import { useImportCookies, usePreviewCookies } from '../useBrowsers';
import { useLocalize } from '~/hooks';
import { problemText } from '../useTenantSettings';
import { Callout, SAVE, StepButtons, StepDialog } from '../ui';
import { errorCode, sniffFormat, tooLarge } from './cookieFile';

const LINK =
  'underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

/**
 * Four steps: how to get a cookie file, choose it, see what is in it, import it. The file's text lives in this component's
 * state only while a call needs it: it is dropped the moment the import settles, and with the dialog.
 */
export function ImportCookiesDialog({
  name,
  onClose,
  onCheck,
  inWizard = false,
}: {
  name: string;
  onClose: () => void;
  /** Opens the browser to look at the result. */
  onCheck: (name: string) => void;
  /** Inside the profile wizard the next thing is its own check of the accounts, not the browser's screen. */
  inWizard?: boolean;
}) {
  const localize = useLocalize();
  const preview = usePreviewCookies();
  const importer = useImportCookies();
  const [step, setStep] = useState(0);
  const [text, setText] = useState<string | null>(null);
  const [shown, setShown] = useState<CookiePreview | null>(null);
  const [result, setResult] = useState<CookieImportResult | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const label = name;

  // The file text goes with the dialog.
  useEffect(() => () => setText(null), []);

  const clearFile = () => {
    setText(null);
    setShown(null);
    if (input.current) {
      input.current.value = '';
    }
  };

  const onPick = (file: File | undefined) => {
    setProblem(null);
    if (!file) {
      return;
    }
    if (tooLarge(file.size)) {
      clearFile();
      setProblem(localize('com_tenant_settings_browsers_file_big'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => {
      clearFile();
      setProblem(localize('com_tenant_settings_browsers_file_unreadable'));
    };
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      if (sniffFormat(file.name, content) === 'unknown') {
        clearFile();
        setProblem(localize('com_tenant_settings_browsers_file_unknown'));
        return;
      }
      setText(content);
      preview.mutate(
        { name, text: content },
        {
          onSuccess: (answer) => {
            setShown(answer);
            setStep(2);
          },
          onError: (e) => {
            clearFile();
            setProblem(problemText(e) || localize('com_tenant_settings_error'));
          },
          onSettled: () => preview.reset(),
        },
      );
    };
    reader.readAsText(file);
  };

  const run = () => {
    if (text === null) {
      return;
    }
    setProblem(null);
    importer.mutate(
      { name, text },
      {
        onSuccess: (answer) => setResult(answer),
        onError: (e) => {
          setProblem(
            errorCode(e) === 'profile_busy'
              ? localize('com_tenant_settings_browsers_busy')
              : problemText(e) || localize('com_tenant_settings_error'),
          );
          if (errorCode(e) !== 'profile_busy') {
            setStep(1);
          }
        },
        onSettled: () => {
          setText(null);
          importer.reset();
        },
      },
    );
  };

  if (result) {
    return (
      <StepDialog
        open
        onOpenChange={(o) => !o && onClose()}
        title={localize('com_tenant_settings_browsers_import_title', { name: label })}
        stepTitle={localize('com_tenant_settings_browsers_done')}
        step={3}
        steps={4}
        footer={
          <>
            <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
              {localize('com_ui_close')}
            </Button>
            <Button type="button" className={SAVE} onClick={() => onCheck(name)}>
              {localize(
                inWizard
                  ? 'com_tenant_settings_pw_import_check'
                  : 'com_tenant_settings_browsers_check',
              )}
            </Button>
          </>
        }
      >
        <Callout tone="ok" role="status">
          {localize('com_tenant_settings_browsers_result', {
            count: result.landed,
            landed: result.landed,
            total: result.total,
          })}
        </Callout>
        {result.domains.length > 0 ? (
          <div>
            <p className="text-sm font-medium">
              {localize('com_tenant_settings_browsers_result_sites')}
            </p>
            <p className="text-text-secondary mt-0.5 text-sm">
              {result.domains.map((d) => d.domain).join(', ')}
            </p>
          </div>
        ) : null}
        {result.rejectedDomains.length > 0 ? (
          <Callout tone="warn">
            {localize('com_tenant_settings_browsers_result_refused', {
              sites: result.rejectedDomains.join(', '),
            })}
          </Callout>
        ) : null}
        <p className="text-text-secondary text-sm">
          {localize(
            inWizard
              ? 'com_tenant_settings_pw_import_honest'
              : 'com_tenant_settings_browsers_result_honest',
          )}
        </p>
      </StepDialog>
    );
  }

  const stepTitles = [
    localize('com_tenant_settings_browsers_imp_step_get'),
    localize('com_tenant_settings_browsers_imp_step_choose'),
    localize('com_tenant_settings_browsers_imp_step_inside'),
    localize('com_tenant_settings_browsers_imp_step_import'),
  ];

  return (
    <StepDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={localize('com_tenant_settings_browsers_import_title', { name: label })}
      stepTitle={stepTitles[step]}
      step={step}
      steps={4}
      footer={
        <StepButtons
          step={step}
          last={step === 3}
          canNext={
            step === 0 ||
            (step === 2 && shown !== null && shown.usable > 0) ||
            (step === 3 && text !== null)
          }
          busy={importer.isLoading}
          onBack={() => setStep(step - 1)}
          onNext={() => setStep(step + 1)}
          onSave={run}
          onCancel={onClose}
          saveLabel={localize('com_tenant_settings_browsers_import_into', { name: label })}
        />
      }
    >
      {problem ? <Callout tone="error">{problem}</Callout> : null}
      {step === 0 ? (
        <>
          <p className="text-sm">{localize('com_tenant_settings_browsers_imp_what')}</p>
          <p className="text-sm">{localize('com_tenant_settings_browsers_imp_how')}</p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>
              <a
                className={LINK}
                href="https://cookie-editor.com/"
                target="_blank"
                rel="noopener noreferrer"
              >
                {localize('com_tenant_settings_browsers_imp_link_json')}
              </a>
            </li>
            <li>
              <a
                className={LINK}
                href="https://github.com/kairi003/Get-cookies.txt-LOCALLY"
                target="_blank"
                rel="noopener noreferrer"
              >
                {localize('com_tenant_settings_browsers_imp_link_txt')}
              </a>
            </li>
          </ul>
          <Callout tone="warn">{localize('com_tenant_settings_browsers_imp_secure')}</Callout>
        </>
      ) : null}
      {step === 1 ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="cookie-file" className="text-sm font-medium">
            {localize('com_tenant_settings_browsers_file_label')}
          </label>
          <p id="cookie-file-help" className="text-text-secondary text-xs">
            {localize('com_tenant_settings_browsers_file_help')}
          </p>
          <input
            ref={input}
            id="cookie-file"
            type="file"
            accept=".txt,.json,text/plain,application/json"
            aria-describedby="cookie-file-help"
            disabled={preview.isLoading}
            onChange={(e) => onPick(e.target.files?.[0])}
            className="border-border-light bg-surface-secondary file:bg-surface-tertiary file:text-text-primary focus-visible:ring-ring-primary min-h-11 w-full rounded-lg border px-3 py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:px-3 file:py-1.5 file:text-sm focus-visible:ring-2 focus-visible:outline-none"
          />
          {preview.isLoading ? (
            <p role="status" className="text-text-secondary text-xs">
              {localize('com_tenant_settings_browsers_file_checking')}
            </p>
          ) : null}
        </div>
      ) : null}
      {step === 2 && shown ? (
        <>
          <p className="text-sm">
            {localize(
              shown.format === 'json'
                ? 'com_tenant_settings_browsers_prev_json'
                : 'com_tenant_settings_browsers_prev_txt',
            )}{' '}
            {localize('com_tenant_settings_browsers_prev_counts', {
              usable: shown.usable,
              expired: shown.expired,
              skipped: shown.skipped,
            })}
          </p>
          {shown.domains.length > 0 ? (
            <ul
              aria-label={localize('com_tenant_settings_browsers_prev_sites')}
              className="divide-border-light border-border-light max-h-48 divide-y overflow-y-auto rounded-lg border px-3 text-sm"
            >
              {shown.domains.map((d) => (
                <li key={d.domain} className="flex justify-between gap-3 py-1.5">
                  <span className="min-w-0 truncate">{d.domain}</span>
                  <span className="text-text-secondary">
                    {localize('com_tenant_settings_browsers_prev_count', { count: d.count })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {shown.usable === 0 ? (
            <Callout tone="error">{localize('com_tenant_settings_browsers_prev_none')}</Callout>
          ) : null}
          <Callout tone="warn">{localize('com_tenant_settings_browsers_prev_warn')}</Callout>
          <button
            type="button"
            className={`${LINK} min-h-11 self-start text-sm`}
            onClick={() => {
              clearFile();
              setStep(1);
            }}
          >
            {localize('com_tenant_settings_browsers_another')}
          </button>
        </>
      ) : null}
      {step === 3 && shown ? (
        <>
          <p className="text-sm">
            {localize('com_tenant_settings_browsers_imp_review', {
              cookies: localize('com_tenant_settings_browsers_imp_review_cookies', {
                count: shown.usable,
                sites: localize('com_tenant_settings_browsers_sites_count', {
                  count: shown.domains.length,
                }),
              }),
              name: label,
            })}
          </p>
          <p className="text-text-secondary text-sm">
            {localize('com_tenant_settings_browsers_imp_review_after')}
          </p>
        </>
      ) : null}
    </StepDialog>
  );
}
