import { CircleAlert, CircleCheck } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { useHealth } from '../useHealth';
import { Block, Callout, card } from '../ui';
import { formatWhen } from '~/utils';

/**
 * What the installation's own check last saw (LOR-783): one sentence on whether everything works, and, for each part that does not, the check's own words and since when.
 * It is drawn only where the check is on and has answered; a service that cannot be asked leaves the area as it was.
 */
export default function InstallationCheck({ lang }: { lang: string }) {
  const localize = useLocalize();
  const health = useHealth();
  const data = health.data;
  if (!data || !data.enabled) {
    return null;
  }
  const broken = data.checks.filter((check) => check.status === 'broken');
  const checkedAt = data.checkedAt
    ? localize('com_tenant_settings_health_checked', { when: formatWhen(data.checkedAt, lang) })
    : localize('com_tenant_settings_health_none');

  return (
    <Block
      title={localize('com_tenant_settings_health_title')}
      help={localize('com_tenant_settings_health_help')}
    >
      <div data-testid="installation-check">
        {data.checkedAt === null ? (
          <Callout tone="info" role="status">
            {checkedAt}
          </Callout>
        ) : (
          <Callout tone={data.ok ? 'ok' : 'error'} role="status">
            <p className="flex items-center gap-2 font-medium">
              {data.ok ? (
                <CircleCheck aria-hidden="true" className="text-status-success h-4 w-4 shrink-0" />
              ) : (
                <CircleAlert aria-hidden="true" className="text-status-error h-4 w-4 shrink-0" />
              )}
              {data.ok
                ? localize('com_tenant_settings_health_ok')
                : localize('com_tenant_settings_health_broken')}
            </p>
            <p className="text-text-secondary mt-1">
              {localize('com_tenant_settings_health_parts', { count: data.checks.length })}{' '}
              {checkedAt}
            </p>
          </Callout>
        )}
        {data.stale && data.checkedAt !== null ? (
          <Callout tone="warn" role="status" className="mt-2">
            {localize('com_tenant_settings_health_stale')}
          </Callout>
        ) : null}
        {broken.length > 0 ? (
          <ul className={`${card} mt-3`}>
            {broken.map((check) => (
              <li key={check.name} className="py-3 text-sm">
                <p className="font-medium break-words">{check.name}</p>
                <p className="text-text-secondary mt-0.5 break-words">{check.reason}</p>
                {check.since ? (
                  <p className="text-text-secondary mt-0.5 text-xs">
                    {localize('com_tenant_settings_health_since', {
                      when: formatWhen(check.since, lang),
                    })}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Block>
  );
}
