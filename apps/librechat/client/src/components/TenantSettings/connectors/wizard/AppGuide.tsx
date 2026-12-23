import { useId, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL, FormRow } from '../../ui';

/** The address the vendor sends the person back to after they sign in: the head's own OAuth callback for this connector. */
export const redirectAddress = (origin: string, server: string): string =>
  `${origin}/api/mcp/${encodeURIComponent(server)}/oauth/callback`;

/**
 * A vendor that needs an app registered with it (decided 2026-10-30): numbered instructions, the redirect address to copy, and the
 * two values the vendor gives back. They are typed once into password fields, held by the wizard until the Add sends them, never
 * written to the address and never drawn again; the wizard clears them the moment that call settles.
 */
export function AppGuide({
  server,
  steps,
  appUrl,
  clientId,
  clientSecret,
  onClientId,
  onClientSecret,
  scope,
}: {
  /** The server name the connector will have: the redirect address names it. */
  server: string;
  /** The lines of how to register the app. */
  steps: string[];
  appUrl?: string;
  clientId: string;
  clientSecret: string;
  onClientId: (next: string) => void;
  onClientSecret: (next: string) => void;
  /** An optional field of the permissions to ask for, by address; the catalog's entry states its own. */
  scope?: { value: string; onChange: (next: string) => void };
}) {
  const localize = useLocalize();
  const ids = { id: useId(), secret: useId(), scope: useId() };
  const [copied, setCopied] = useState(false);
  const redirect = redirectAddress(window.location.origin, server);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{localize('com_tenant_settings_cw_app_intro')}</p>
      {appUrl ? (
        <a
          href={appUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-medium underline underline-offset-2"
        >
          {localize('com_tenant_settings_cw_app_open')}
          <ExternalLink aria-hidden="true" className="h-4 w-4" />
          <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
        </a>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">{localize('com_tenant_settings_cw_app_redirect')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code
            data-testid="cw-redirect"
            className="border-border-medium bg-surface-secondary min-w-0 rounded-lg border px-3 py-2 text-sm break-all"
          >
            {redirect}
          </code>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              void navigator.clipboard.writeText(redirect).then(() => setCopied(true));
            }}
          >
            {copied
              ? localize('com_tenant_settings_cw_app_copied')
              : localize('com_tenant_settings_cw_app_copy')}
          </Button>
        </div>
        <p aria-live="polite" className="sr-only">
          {copied ? localize('com_tenant_settings_cw_app_copied') : ''}
        </p>
      </div>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        {steps.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
      <FormRow
        label={localize('com_tenant_settings_cw_app_client_id')}
        htmlFor={ids.id}
        help={localize('com_tenant_settings_cw_app_secret_help')}
      >
        <Input
          id={ids.id}
          className={CONTROL}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={clientId}
          aria-describedby={`${ids.id}-help`}
          onChange={(event) => onClientId(event.target.value)}
        />
      </FormRow>
      <FormRow label={localize('com_tenant_settings_cw_app_client_secret')} htmlFor={ids.secret}>
        <Input
          id={ids.secret}
          className={CONTROL}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={clientSecret}
          onChange={(event) => onClientSecret(event.target.value)}
        />
      </FormRow>
      {scope ? (
        <FormRow
          label={localize('com_tenant_settings_cw_app_scope')}
          htmlFor={ids.scope}
          help={localize('com_tenant_settings_cw_app_scope_help')}
        >
          <Input
            id={ids.scope}
            className={CONTROL}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={scope.value}
            aria-describedby={`${ids.scope}-help`}
            onChange={(event) => scope.onChange(event.target.value)}
          />
        </FormRow>
      ) : null}
    </div>
  );
}
