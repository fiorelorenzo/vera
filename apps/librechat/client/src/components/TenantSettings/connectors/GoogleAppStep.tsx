import { useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { CONTROL, Callout, FormRow } from '../ui';
import { problemText } from '../useTenantSettings';
import { MAX_CLIENT_FILE_BYTES, clientFileProblem, clientProblemOfError } from './googleOps';
import type { ClientFileProblem } from './googleOps';
import type { CatalogAuth } from './wizard/api';
import { linesOf } from './wizard/common';
import { useSaveGoogleClient } from './wizard/google';

type Hosted = Extract<CatalogAuth, { kind: 'hosted' }>;

const PROBLEMS: Record<ClientFileProblem | 'bad_server', TranslationKeys> = {
  not_json: 'com_tenant_settings_gw_file_not_json',
  not_desktop: 'com_tenant_settings_gw_file_not_desktop',
  no_client: 'com_tenant_settings_gw_file_no_client',
  bad_server: 'com_tenant_settings_gw_file_bad_server',
};

const LINK =
  'inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-medium text-text-primary underline underline-offset-2';

const FILE =
  'block w-full text-sm text-text-secondary file:mr-3 file:min-h-11 file:cursor-pointer file:rounded-lg file:border file:border-border-medium file:bg-transparent file:px-3 file:text-sm file:font-medium file:text-text-primary hover:file:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-70 disabled:file:cursor-not-allowed';

/**
 * The second step of the Google wizard (LOR-800): the clicks that make the Google app the account signs in with, in words; the account's address and a
 * short name; and the client file Google gives at the end. The file is read here, checked, sent once with `PUT /google-accounts/client` the moment it is
 * chosen, and gone: its text is held by this handler only, never in state that draws, in the address, in storage, in the query cache, in a log or in an
 * error. What the page keeps is the fact that it was saved, under which server.
 */
export function GoogleAppStep({
  auth,
  lang,
  email,
  label,
  emailProblem,
  labelProblem,
  server,
  saved,
  stale,
  blocked,
  onEmail,
  onLabel,
  onSaved,
}: {
  auth: Hosted;
  lang: string;
  email: string;
  label: string;
  /** What is wrong with the address and the short name, in words (null while fine or still empty). */
  emailProblem: string | null;
  labelProblem: string | null;
  /** The server name the account will have, or empty while the address or the short name cannot make one. */
  server: string;
  /** The client file is saved under `server`. */
  saved: boolean;
  /** A client file was saved under another name (the short name changed after): it must be chosen again. */
  stale: boolean;
  /** The installation cannot take this account (the service says why, or no port is left): the file is not asked for. */
  blocked: boolean;
  onEmail: (next: string) => void;
  onLabel: (next: string) => void;
  onSaved: (server: string) => void;
}) {
  const localize = useLocalize();
  const ids = { email: useId(), label: useId(), file: useId() };
  const input = useRef<HTMLInputElement>(null);
  const save = useSaveGoogleClient();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ready = server !== '' && emailProblem === null && email.trim() !== '' && !blocked;

  const clear = () => {
    if (input.current) input.current.value = '';
  };
  const refuse = (text: string) => {
    setProblem(text);
    setSending(false);
    clear();
  };

  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !ready) return;
    setProblem(null);
    if (file.size > MAX_CLIENT_FILE_BYTES) {
      refuse(localize(PROBLEMS.not_json));
      return;
    }
    setSending(true);
    const reader = new FileReader();
    reader.onerror = () => refuse(localize('com_tenant_settings_gw_file_unreadable'));
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      const wrong = clientFileProblem(text);
      if (wrong) {
        refuse(localize(PROBLEMS[wrong]));
        return;
      }
      // The text goes into this one request and is not kept anywhere: the picker is emptied as soon as the call settles.
      save({ server, file: text })
        .then(() => {
          setSending(false);
          onSaved(server);
        })
        .catch((error: unknown) => {
          const named = clientProblemOfError(error);
          refuse(
            named
              ? localize(PROBLEMS[named])
              : problemText(error) || localize('com_tenant_settings_gw_file_failed'),
          );
        })
        .finally(clear);
    };
    reader.readAsText(file);
  };

  const steps = linesOf(auth.appHelp, lang);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{localize('com_tenant_settings_gw_app_intro')}</p>
      <a
        href={auth.appUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={LINK}
        data-testid="google-console"
      >
        {localize('com_tenant_settings_gw_app_open')}
        <ExternalLink aria-hidden="true" className="h-4 w-4" />
        <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
      </a>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        {steps.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
      <section
        aria-label={localize('com_tenant_settings_gw_apis_title', { count: auth.apis.length })}
      >
        <h4 className="text-sm font-medium">
          {localize('com_tenant_settings_gw_apis_title', { count: auth.apis.length })}
        </h4>
        {/* Plain links, not list items: the chat's own `li a` rule (mobile.css) would colour them in the dark theme. */}
        <div className="mt-1 flex flex-wrap gap-x-5">
          {auth.apis.map((api) => (
            <a
              key={api.id}
              href={`https://console.cloud.google.com/apis/enableflow;apiid=${encodeURIComponent(api.id)}`}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK}
            >
              {localize('com_tenant_settings_gw_api_enable', { name: api.name })}
              <ExternalLink aria-hidden="true" className="h-4 w-4" />
              <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
            </a>
          ))}
        </div>
      </section>

      <FormRow
        label={localize('com_tenant_settings_gw_email_label')}
        help={localize('com_tenant_settings_gw_email_help')}
        problem={emailProblem}
        htmlFor={ids.email}
      >
        <Input
          id={ids.email}
          className={CONTROL}
          type="email"
          inputMode="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          aria-invalid={emailProblem ? true : undefined}
          aria-describedby={
            emailProblem ? `${ids.email}-help ${ids.email}-problem` : `${ids.email}-help`
          }
          onChange={(event) => onEmail(event.target.value)}
        />
      </FormRow>
      <FormRow
        label={localize('com_tenant_settings_gw_label_label')}
        help={localize('com_tenant_settings_gw_label_help')}
        problem={labelProblem}
        htmlFor={ids.label}
      >
        <Input
          id={ids.label}
          className={CONTROL}
          maxLength={40}
          autoComplete="off"
          value={label}
          aria-invalid={labelProblem ? true : undefined}
          aria-describedby={
            labelProblem ? `${ids.label}-help ${ids.label}-problem` : `${ids.label}-help`
          }
          onChange={(event) => onLabel(event.target.value)}
        />
        {server && !labelProblem ? (
          <p className="text-text-secondary text-xs break-all">
            {localize('com_tenant_settings_connectors_name_hint', { name: server })}
          </p>
        ) : null}
      </FormRow>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.file} className="text-sm font-medium">
          {localize('com_tenant_settings_gw_file_label')}
        </label>
        <p id={`${ids.file}-help`} className="text-text-secondary text-xs">
          {localize('com_tenant_settings_gw_file_help')}
        </p>
        <input
          ref={input}
          id={ids.file}
          type="file"
          accept=".json,application/json"
          className={saved && !sending ? 'sr-only' : FILE}
          disabled={!ready || sending}
          aria-describedby={`${ids.file}-help`}
          onChange={choose}
        />
        {!ready && !saved && !blocked ? (
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_gw_file_first')}
          </p>
        ) : null}
        {sending ? (
          <p role="status" className="text-text-secondary text-xs">
            {localize('com_tenant_settings_gw_file_sending')}
          </p>
        ) : null}
        {stale && !saved && !sending ? (
          <p role="status" className="text-text-secondary text-xs">
            {localize('com_tenant_settings_gw_file_stale')}
          </p>
        ) : null}
        {saved && !sending ? (
          <div className="flex flex-col items-start gap-2">
            <Callout icon tone="ok" role="status">
              {localize('com_tenant_settings_gw_file_saved')}
              <span className="text-text-secondary block text-xs">
                {localize('com_tenant_settings_gw_file_saved_help')}
              </span>
            </Callout>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!ready}
              onClick={() => input.current?.click()}
            >
              {localize('com_tenant_settings_gw_file_another')}
            </Button>
          </div>
        ) : null}
        {problem ? (
          <p role="alert" className="text-status-error text-xs">
            {problem}
          </p>
        ) : null}
      </div>
    </div>
  );
}
