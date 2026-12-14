import { Check, CircleAlert, X } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { Callout } from '~/components/TenantSettings/ui';
import { readableName } from '~/components/TenantSettings/labels';
import { useHookSettings, useSetHookSettings } from './api';

/** One of the person's Google accounts, by its Vera connector name: the name is what the Gmail check recognises a server by. */
export type GoogleAccount = { name: string; title?: string };

/**
 * The hooks' settings, one set for all of the person's machines: today the Gmail check's mailboxes whose signature carries no name, picked from the
 * Google accounts the person has connected, never typed. Saved at once; every machine takes the change at its next sync. A name kept in the settings that is
 * no longer one of the person's accounts is shown as such, with Remove.
 */
export function HookSettings({ accounts }: { accounts: GoogleAccount[] }) {
  const localize = useLocalize();
  const settings = useHookSettings(true);
  const save = useSetHookSettings();
  const names = settings.data?.gmail.typedClosingServers ?? [];
  const known = new Set(accounts.map((account) => account.name));
  const gone = names.filter((name) => !known.has(name));
  const change = (next: string[]) => save.mutate({ gmail: { typedClosingServers: next } });
  const toggle = (name: string) =>
    change(names.includes(name) ? names.filter((n) => n !== name) : [...names, name]);

  return (
    <section
      aria-label={localize('com_machines_hook_settings_title')}
      className="mt-6"
      data-testid="hook-settings"
    >
      <h3 className="text-base font-semibold">{localize('com_machines_hook_settings_title')}</h3>
      <p className="text-text-secondary mt-0.5 text-sm">
        {localize('com_machines_hook_settings_help')}
      </p>
      {settings.isError ? (
        <div className="mt-2">
          <Callout tone="error">{localize('com_machines_hook_settings_unavailable')}</Callout>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          <h4 id="hook-settings-gmail" className="text-sm font-semibold">
            {localize('com_machines_hook_settings_gmail')}
          </h4>
          <p className="text-text-secondary text-xs">
            {localize('com_machines_hook_settings_gmail_help')}
          </p>
          {accounts.length === 0 && gone.length === 0 ? (
            <p className="text-text-secondary text-sm">
              {localize('com_machines_hook_settings_no_accounts')}
            </p>
          ) : (
            <ul aria-labelledby="hook-settings-gmail" className="flex flex-wrap gap-2">
              {accounts.map((account) => {
                const on = names.includes(account.name);
                return (
                  <li key={account.name}>
                    <button
                      type="button"
                      aria-pressed={on}
                      disabled={!settings.data || save.isLoading}
                      data-testid={`hook-mailbox-${account.name}`}
                      onClick={() => toggle(account.name)}
                      className={cn(
                        'inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium',
                        on
                          ? 'border-status-success text-status-success'
                          : 'border-border-medium text-text-primary',
                      )}
                    >
                      {on ? <Check className="h-4 w-4" aria-hidden="true" /> : null}
                      {account.title ?? account.name}
                    </button>
                  </li>
                );
              })}
              {gone.map((name) => (
                <li
                  key={name}
                  data-testid={`hook-mailbox-gone-${name}`}
                  className="border-status-warning text-status-warning inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 text-sm"
                >
                  <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="font-medium">{readableName(name)}</span>
                  <span>{localize('com_machines_hook_settings_gone')}</span>
                  <button
                    type="button"
                    disabled={save.isLoading}
                    onClick={() => change(names.filter((n) => n !== name))}
                    className="text-text-primary inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium underline"
                    aria-label={localize('com_machines_hook_settings_remove_label', {
                      name: readableName(name),
                    })}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    {localize('com_machines_remove')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {save.isError ? (
            <p role="alert" className="text-status-error text-xs">
              {localize('com_machines_hook_settings_failed')}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
