import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Callout } from '../../ui';

/** What the check of a PostgreSQL connection found, the page's own record of it: the connection itself is never part of it. */
export type DatabaseVerdict =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ok'; count?: number }
  | { state: 'bad'; code?: string; reason?: string };

/** The sentence of each code the head's check answers with (`services/tenantDatabaseProbe.js`). */
const CODES: Record<string, TranslationKeys> = {
  not_connection: 'com_tenant_settings_pg_code_not_connection',
  auth: 'com_tenant_settings_pg_code_auth',
  host_not_found: 'com_tenant_settings_pg_code_host_not_found',
  unreachable: 'com_tenant_settings_pg_code_unreachable',
  tls: 'com_tenant_settings_pg_code_tls',
  ssh: 'com_tenant_settings_pg_code_ssh',
  database_missing: 'com_tenant_settings_pg_code_database_missing',
  not_available: 'com_tenant_settings_pg_code_not_available',
  call_failed: 'com_tenant_settings_pg_code_call_failed',
  timeout: 'com_tenant_settings_pg_code_timeout',
  forbidden: 'com_tenant_settings_pg_code_forbidden',
  busy: 'com_tenant_settings_pg_code_busy',
};

/**
 * The button that proves the connection typed above and what it found: the connector's own database server was started with it and asked for
 * its schemas, so the Connect step is left only on a connection that works. Typing again takes the verdict away (the page resets it).
 */
export function DatabaseCheck({
  verdict,
  ready,
  onRun,
}: {
  verdict: DatabaseVerdict;
  /** The form is filled in: there is something to check. */
  ready: boolean;
  onRun: () => void;
}) {
  const localize = useLocalize();
  const checking = verdict.state === 'checking';
  return (
    <div className="flex flex-col gap-3">
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        loading={checking}
        disabled={!ready || checking}
        onClick={onRun}
      >
        {localize('com_tenant_settings_pg_check')}
      </Button>
      <div aria-live="polite">
        {verdict.state === 'ok' ? (
          <Callout icon tone="ok" role="status">
            {verdict.count === undefined
              ? localize('com_tenant_settings_pg_check_ok')
              : localize('com_tenant_settings_pg_check_ok_count', { count: verdict.count })}
          </Callout>
        ) : null}
        {verdict.state === 'bad' ? (
          <Callout icon tone="warn" role="status">
            {(verdict.code && CODES[verdict.code] ? localize(CODES[verdict.code]) : '') ||
              verdict.reason ||
              localize('com_tenant_settings_pg_code_failed')}
          </Callout>
        ) : null}
      </div>
    </div>
  );
}
