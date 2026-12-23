import { useId } from 'react';
import { Input, Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { CONTROL, FormRow, SELECT } from '../../ui';
import { formProblems } from '../postgresOps';
import type { DatabaseAuth, FieldProblem, FormField, PostgresForm } from '../postgresOps';

const PROBLEM: Record<Exclude<FieldProblem, 'empty'>, TranslationKeys> = {
  name_chars: 'com_tenant_settings_connectors_name_chars',
  name_short: 'com_tenant_settings_connectors_name_short',
  host: 'com_tenant_settings_pg_problem_host',
  port: 'com_tenant_settings_pg_problem_port',
  text: 'com_tenant_settings_pg_problem_text',
  variable: 'com_tenant_settings_pg_problem_variable',
  key: 'com_tenant_settings_pg_problem_key',
};

const SSL_TEXT: Record<string, TranslationKeys> = {
  disable: 'com_tenant_settings_pg_ssl_disable',
  require: 'com_tenant_settings_pg_ssl_require',
  'verify-ca': 'com_tenant_settings_pg_ssl_verify_ca',
  'verify-full': 'com_tenant_settings_pg_ssl_verify_full',
};

/**
 * The Connect step of a PostgreSQL connector: how to reach the database, and, when it is only reachable through a jump host, the SSH
 * tunnel. Whatever is typed is held by the wizard, sent in the one change the Add step makes (as one credential, never in the configuration) and
 * cleared the moment that call settles. A problem is shown under a field once something is typed in it; an empty field says nothing until the
 * step cannot be left.
 */
export function PostgresFields({
  auth,
  form,
  onChange,
}: {
  auth: DatabaseAuth;
  form: PostgresForm;
  onChange: (next: PostgresForm) => void;
}) {
  const localize = useLocalize();
  const base = useId();
  const id = (field: string) => `${base}-${field}`;
  const problems = formProblems(form);
  const set = <K extends FormField>(field: K, value: PostgresForm[K]) =>
    onChange({ ...form, [field]: value });
  const problem = (field: FormField): string | null => {
    const found = problems[field];
    return found && found !== 'empty' ? localize(PROBLEM[found]) : null;
  };
  const text = (
    field: FormField,
    label: string,
    options: { help?: string; type?: string; inputMode?: 'numeric'; className?: string } = {},
  ) => (
    <div className={options.className}>
      <FormRow label={label} htmlFor={id(field)} help={options.help} problem={problem(field)}>
        <Input
          id={id(field)}
          className={CONTROL}
          type={options.type ?? 'text'}
          inputMode={options.inputMode}
          autoComplete={options.type === 'password' ? 'new-password' : 'off'}
          autoCapitalize="none"
          spellCheck={false}
          value={String(form[field])}
          aria-invalid={problem(field) !== null}
          aria-describedby={
            [options.help ? `${id(field)}-help` : '', problem(field) ? `${id(field)}-problem` : '']
              .filter(Boolean)
              .join(' ') || undefined
          }
          onChange={(event) => set(field, event.target.value as never)}
        />
      </FormRow>
    </div>
  );
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{localize('com_tenant_settings_pg_intro')}</p>
      {text('name', localize('com_tenant_settings_pg_name'), {
        help: localize('com_tenant_settings_pg_name_help'),
      })}
      <div className="grid gap-4 md:grid-cols-4">
        {text('host', localize('com_tenant_settings_pg_host'), { className: 'md:col-span-3' })}
        {text('port', localize('com_tenant_settings_pg_port'), { inputMode: 'numeric' })}
      </div>
      {text('database', localize('com_tenant_settings_pg_database'))}
      <div className="grid gap-4 md:grid-cols-2">
        {text('user', localize('com_tenant_settings_pg_user'))}
        {text('password', localize('com_tenant_settings_pg_password'), { type: 'password' })}
      </div>
      <FormRow
        label={localize('com_tenant_settings_pg_sslmode')}
        htmlFor={id('sslmode')}
        help={localize('com_tenant_settings_pg_sslmode_help')}
      >
        <select
          id={id('sslmode')}
          className={SELECT}
          value={form.sslmode}
          aria-describedby={`${id('sslmode')}-help`}
          onChange={(event) => set('sslmode', event.target.value)}
        >
          {auth.sslModes.map((mode) => (
            <option key={mode} value={mode}>
              {SSL_TEXT[mode] ? localize(SSL_TEXT[mode]) : mode}
            </option>
          ))}
        </select>
      </FormRow>

      <div className="flex flex-col gap-1">
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={form.readOnly}
            aria-describedby={`${id('readonly')}-help`}
            onChange={(event) => set('readOnly', event.target.checked)}
          />
          {localize('com_tenant_settings_pg_readonly')}
        </label>
        <p id={`${id('readonly')}-help`} className="text-text-secondary text-xs">
          {form.readOnly
            ? localize('com_tenant_settings_pg_readonly_on')
            : localize('com_tenant_settings_pg_readonly_off')}
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={form.tunnel}
            aria-describedby={`${id('tunnel')}-help`}
            onChange={(event) => set('tunnel', event.target.checked)}
          />
          {localize('com_tenant_settings_pg_tunnel')}
        </label>
        <p id={`${id('tunnel')}-help`} className="text-text-secondary text-xs">
          {localize('com_tenant_settings_pg_tunnel_help')}
        </p>
      </div>
      {form.tunnel ? (
        <div className="border-border-light flex flex-col gap-4 border-l-2 pl-4">
          <div className="grid gap-4 md:grid-cols-4">
            {text('sshHost', localize('com_tenant_settings_pg_ssh_host'), {
              className: 'md:col-span-3',
            })}
            {text('sshPort', localize('com_tenant_settings_pg_port'), { inputMode: 'numeric' })}
          </div>
          {text('sshUser', localize('com_tenant_settings_pg_ssh_user'))}
          <FormRow
            label={localize('com_tenant_settings_pg_ssh_key')}
            htmlFor={id('sshKey')}
            help={localize('com_tenant_settings_pg_ssh_key_help')}
            problem={problem('sshKey')}
          >
            <Textarea
              id={id('sshKey')}
              rows={6}
              className="border-border-medium bg-surface-secondary rounded-lg border font-mono text-xs"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={form.sshKey}
              aria-invalid={problem('sshKey') !== null}
              aria-describedby={`${id('sshKey')}-help`}
              onChange={(event) => set('sshKey', event.target.value)}
            />
          </FormRow>
        </div>
      ) : null}
    </div>
  );
}
