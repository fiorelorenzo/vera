import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';
import { voiceLabel } from '../../labels';
import { scopeOf } from '../../people/ops';
import { Callout, Checklist } from '../../ui';
import { isClientVoice } from '../ops';

type Config = Record<string, any>;

/** Whether a role reaches every connector, the connector just added included: an administrator, or a list that is everything. */
const reachesAll = (role: Config): boolean =>
  role.admin === true || scopeOf(role.connectors).mode === 'all';

/**
 * Who uses the connector: the voices as a tick list (the default pre-ticked by the wizard, a client's voice never), and the roles as a
 * read-only table, because adding a connector mounts it on voices only; which roles reach it stays with people management.
 */
export function WhoStep({
  voices,
  servers,
  roles,
  lang,
  chosen,
  onChange,
  closed,
}: {
  voices: Config[];
  servers: Config[];
  roles: Config[];
  lang: string;
  chosen: string[];
  onChange: (next: string[]) => void;
  /** The closed line of what runs freely and what asks, and its two lists. */
  closed?: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <>
      <p className="text-sm">{localize('com_tenant_settings_cw_who_sentence')}</p>
      <Checklist
        legend={localize('com_tenant_settings_connectors_who_title')}
        help={localize('com_tenant_settings_connectors_add_who_help')}
        empty={localize('com_tenant_settings_connectors_who_empty')}
        options={voices.map((voice) => ({
          value: String(voice.id),
          label: voiceLabel(voice, lang),
          hint: isClientVoice(voice, servers)
            ? localize('com_tenant_settings_cw_who_client')
            : undefined,
        }))}
        value={chosen}
        onChange={onChange}
      />
      {chosen.length === 0 ? (
        <p role="alert" className="text-status-error text-xs">
          {localize('com_tenant_settings_connectors_add_who_none')}
        </p>
      ) : null}
      {roles.length > 0 ? (
        <section aria-label={localize('com_tenant_settings_cw_roles_title')}>
          <h4 className="text-sm font-medium">{localize('com_tenant_settings_cw_roles_title')}</h4>
          <p className="text-text-secondary mt-0.5 text-xs">
            {localize('com_tenant_settings_cw_roles_help')}
          </p>
          <ul className="divide-border-light border-border-light mt-2 divide-y rounded-lg border px-3">
            {roles.map((role) => (
              <li
                key={String(role.name)}
                className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 py-2 text-sm"
              >
                <span className="font-medium break-words">{String(role.name)}</span>
                <span className="text-text-secondary text-xs">
                  {reachesAll(role)
                    ? localize('com_tenant_settings_cw_roles_all')
                    : localize('com_tenant_settings_cw_roles_listed')}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <Callout icon tone="info">
        {localize('com_tenant_settings_cw_roles_ask')}
      </Callout>
      {closed}
    </>
  );
}
