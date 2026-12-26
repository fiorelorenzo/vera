import { useState } from 'react';
import { Button, Input } from '@librechat/client';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useMutation } from '@tanstack/react-query';
import { Block, Callout, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { State } from './blocks';
import { useCodeWrite } from './useCodeAdmin';
import type { CodeChecks } from './useCodeAdmin';
import type { CodeConfig } from './model';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const APP_STATE: Record<'ok' | 'app_refused' | 'unreachable', TranslationKeys> = {
  ok: 'com_tenant_settings_code_app_ok',
  app_refused: 'com_tenant_settings_code_app_refused',
  unreachable: 'com_tenant_settings_code_unreachable',
};

const FIELD = 'grid gap-1.5 text-sm font-medium md:grid-cols-[14rem_1fr] md:items-center md:gap-3';

/** Creates the App on GitHub from this installation's manifest: GitHub's page is sent it by a form, and comes back to the head. */
function CreateForm() {
  const localize = useLocalize();
  const [organization, setOrganization] = useState('');
  const create = useMutation(async () => {
    const { action, manifest } = (await request.post(`${apiBaseUrl()}/api/tenant/github/app`, {
      organization: organization.trim(),
    })) as { action: string; manifest: string };
    const form = document.createElement('form');
    form.method = 'post';
    form.action = action;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'manifest';
    input.value = manifest;
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
  });
  return (
    <form
      className="flex flex-col gap-3 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate();
      }}
    >
      <p className="text-text-secondary text-xs">
        {localize('com_tenant_settings_code_app_create_help')}
      </p>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_organization')}
        <Input
          className="h-11"
          autoCapitalize="none"
          spellCheck={false}
          value={organization}
          onChange={(event) => setOrganization(event.target.value)}
        />
      </label>
      {create.error ? (
        <Callout tone="error" icon>
          {problemText(create.error)}
        </Callout>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" variant="submit" className="min-h-11" disabled={create.isLoading}>
          {localize('com_tenant_settings_code_app_create')}
        </Button>
      </div>
    </form>
  );
}

/** An App that exists already: its id and the `.pem` file GitHub gave, tried on GitHub before they are saved. */
function KeyForm({
  forRuns,
  onJob,
  onDone,
}: {
  forRuns: boolean;
  onJob: (id: string) => void;
  onDone: () => void;
}) {
  const localize = useLocalize();
  const [appId, setAppId] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const save = useCodeWrite<{ appId: string; privateKey: string }>('github-app', onJob);
  return (
    <form
      className="flex flex-col gap-3 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({ appId, privateKey }, { onSuccess: onDone });
      }}
    >
      <p className="text-text-secondary text-xs">
        {localize(
          forRuns
            ? 'com_tenant_settings_code_app_permissions'
            : 'com_tenant_settings_code_app_permissions_read',
        )}
      </p>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_id')}
        <Input
          inputMode="numeric"
          className="h-11"
          value={appId}
          onChange={(event) => setAppId(event.target.value)}
        />
      </label>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_key')}
        <input
          type="file"
          accept=".pem"
          className="min-h-11 text-sm"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void file.text().then(setPrivateKey);
          }}
        />
      </label>
      {save.error ? (
        <Callout tone="error" icon>
          {problemText(save.error)}
        </Callout>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="submit"
          className="min-h-11"
          disabled={save.isLoading || appId.trim() === '' || privateKey === ''}
        >
          {localize('com_tenant_settings_code_app_save')}
        </Button>
      </div>
    </form>
  );
}

/** The values a person signs in to an App made by hand with; an App made from the manifest comes with them. */
function SignInForm({ onJob }: { onJob: (id: string) => void }) {
  const localize = useLocalize();
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [slug, setSlug] = useState('');
  const save = useCodeWrite<{ clientId: string; clientSecret: string; slug: string }>(
    'github-sign-in',
    onJob,
  );
  return (
    <form
      className="flex flex-col gap-3 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        const sent = clientSecret;
        setClientSecret('');
        save.mutate({ clientId, clientSecret: sent, slug });
      }}
    >
      <p className="text-sm font-medium">{localize('com_tenant_settings_code_app_sign_in')}</p>
      <p className="text-text-secondary text-xs break-words">
        {localize('com_tenant_settings_code_app_sign_in_help', {
          url: `${window.location.origin}/api/tenant/github/callback`,
        })}
      </p>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_client_id')}
        <Input
          className="h-11"
          autoCapitalize="none"
          spellCheck={false}
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
        />
      </label>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_client_secret')}
        <Input
          type="password"
          autoComplete="new-password"
          className="h-11"
          value={clientSecret}
          onChange={(event) => setClientSecret(event.target.value)}
        />
      </label>
      <label className={FIELD}>
        {localize('com_tenant_settings_code_app_slug')}
        <Input
          className="h-11"
          autoCapitalize="none"
          spellCheck={false}
          value={slug}
          onChange={(event) => setSlug(event.target.value)}
        />
      </label>
      {save.error ? (
        <Callout tone="error" icon>
          {problemText(save.error)}
        </Callout>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="submit"
          className="min-h-11"
          disabled={save.isLoading || clientId.trim() === '' || clientSecret.trim() === ''}
        >
          {localize('com_tenant_settings_code_app_save_sign_in')}
        </Button>
      </div>
    </form>
  );
}

/** Whether chats read the code of the linked repositories: the code reader, turned on or off with its own key. */
function Reading({ on, onJob }: { on: boolean; onJob: (id: string) => void }) {
  const localize = useLocalize();
  const save = useCodeWrite<{ on: boolean }>('reading', onJob);
  return (
    <div className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">{localize('com_tenant_settings_code_reading')}</p>
        <Button
          variant="outline"
          className="min-h-11"
          disabled={save.isLoading}
          onClick={() => save.mutate({ on: !on })}
        >
          {localize(
            on ? 'com_tenant_settings_code_reading_off' : 'com_tenant_settings_code_reading_on',
          )}
        </Button>
      </div>
      <p className="text-text-secondary text-xs">
        {localize('com_tenant_settings_code_reading_help')}
      </p>
      {save.error ? (
        <Callout tone="error" icon>
          {problemText(save.error)}
        </Callout>
      ) : null}
    </div>
  );
}

/** The installation's one GitHub App: made in one step, or an existing one given here. It reads the linked repositories too. */
export default function GitHubApp({
  app,
  checks,
  forRuns,
  reading,
  onJob,
}: {
  app: CodeConfig['githubApp'];
  reading: boolean;
  checks?: CodeChecks;
  /** Vera Code is on, so the App also writes a run's branch. */
  forRuns: boolean;
  onJob: (id: string) => void;
}) {
  const localize = useLocalize();
  const [changing, setChanging] = useState(false);
  const [existing, setExisting] = useState(false);
  const [adding, setAdding] = useState(false);
  const state = checks?.github.app;
  let body = (
    <>
      <CreateForm />
      {existing ? (
        <KeyForm forRuns={forRuns} onJob={onJob} onDone={() => setExisting(false)} />
      ) : (
        <div className="py-2">
          <Button variant="ghost" className="min-h-11" onClick={() => setExisting(true)}>
            {localize('com_tenant_settings_code_app_existing')}
          </Button>
        </div>
      )}
    </>
  );
  if (app) {
    /* An App the runs already use is connected: what linking repositories still needs is offered, never asked for. */
    let signIn = adding ? (
      <SignInForm onJob={onJob} />
    ) : (
      <div className="py-2">
        <Button
          variant="ghost"
          className="h-auto min-h-11 text-start"
          onClick={() => setAdding(true)}
        >
          {localize('com_tenant_settings_code_app_offer_sign_in')}
        </Button>
      </div>
    );
    if (app.clientId) {
      signIn = (
        <div className="flex flex-wrap items-center justify-between gap-2 py-3">
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_code_app_ready')}
          </p>
          {app.slug ? (
            <a
              className="text-link text-xs underline"
              href={`https://github.com/apps/${app.slug}/installations/new`}
              target="_blank"
              rel="noreferrer"
            >
              {localize('com_tenant_settings_code_install_on_github')}
            </a>
          ) : null}
        </div>
      );
    }
    body = (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2 py-3">
          <span className="text-sm">
            {localize('com_tenant_settings_code_app_number', { id: String(app.appId ?? '') })}
          </span>
          <span className="flex flex-wrap items-center gap-2">
            {state ? (
              <State ok={state.ok}>
                {localize(APP_STATE[state.ok ? 'ok' : (state.problem ?? 'unreachable')])}
              </State>
            ) : null}
            <Button
              variant="outline"
              className="min-h-11"
              aria-expanded={changing}
              onClick={() => setChanging(!changing)}
            >
              {localize(
                changing ? 'com_tenant_settings_code_close' : 'com_tenant_settings_code_change',
              )}
            </Button>
          </span>
        </div>
        {changing ? (
          <>
            <KeyForm forRuns={forRuns} onJob={onJob} onDone={() => setChanging(false)} />
            {app.clientId ? <SignInForm onJob={onJob} /> : null}
          </>
        ) : null}
        {signIn}
        {app.clientId ? <Reading on={reading} onJob={onJob} /> : null}
      </>
    );
  }
  return (
    <Block
      title={localize('com_tenant_settings_code_github_app')}
      help={localize('com_tenant_settings_code_github_app_help')}
    >
      <div className={card}>{body}</div>
    </Block>
  );
}
