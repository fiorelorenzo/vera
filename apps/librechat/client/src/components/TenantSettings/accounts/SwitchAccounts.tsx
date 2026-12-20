import { useId } from 'react';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import { Switch, useToastContext } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Segmented } from '../Choices';
import { SERVICE_NAME } from '../models/kindUi';
import type { Service } from '../models/kinds';
import { Callout } from '../ui';
import { problemText } from '../useTenantSettings';
import { accountName, heldOf, stayingOn } from './ops';
import type { Account, SwitchPreference } from './types';
import { useSetSwitchPreference, useSwitchPreferences } from './useAccounts';

const SERVICES: Service[] = ['claude', 'codex'];

/** One plan the person holds two or more accounts of: the switch, and, while it is off, the account to stay on. Saved at once. */
function SwitchRow({
  service,
  held,
  preference,
}: {
  service: Service;
  held: Account[];
  preference: SwitchPreference;
}) {
  const t = useLocalize();
  const { showToast } = useToastContext();
  const labelId = useId();
  const set = useSetSwitchPreference();
  const saved = {
    onSuccess: () => showToast({ message: t('com_settings_saved'), status: 'success' }),
  };
  const plan = t(SERVICE_NAME[service]);
  const staying = stayingOn(held, preference.account);
  return (
    <li className="flex flex-col gap-2 py-3" data-testid={`switch-${service}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span id={labelId} className="text-text-primary text-sm font-medium">
            {t('com_ui_accounts_switch')}
          </span>
          <p className="text-text-secondary mt-0.5 text-xs">
            {preference.autoSwitch
              ? t('com_ui_accounts_switch_on_help', { plan })
              : t('com_ui_accounts_switch_off_help', { plan })}
          </p>
        </div>
        <Switch
          aria-labelledby={labelId}
          checked={preference.autoSwitch}
          disabled={set.isLoading}
          onCheckedChange={(next) => set.mutate({ service, autoSwitch: next }, saved)}
        />
      </div>
      {preference.autoSwitch ? null : (
        <div className="flex flex-col gap-2">
          <p className="text-text-secondary text-xs font-medium">
            {t('com_ui_accounts_switch_stay', { plan })}
          </p>
          <Segmented
            label={t('com_ui_accounts_switch_stay', { plan })}
            value={staying?.id}
            disabled={set.isLoading}
            options={held.map((account) => ({
              value: account.id,
              label: accountName(account),
              disabled: account.state !== 'ok',
            }))}
            onChange={(account) => set.mutate({ service, account }, saved)}
          />
          {staying === null ? (
            <p className="text-status-warning flex items-start gap-1.5 text-xs font-medium">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {t('com_ui_accounts_switch_gone')}
            </p>
          ) : (
            <p className="text-text-secondary flex items-start gap-1.5 text-xs">
              <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {t('com_ui_accounts_switch_staying', { name: accountName(staying) })}
            </p>
          )}
        </div>
      )}
      {set.error ? (
        <Callout tone="error">{problemText(set.error) || t('com_tenant_settings_error')}</Callout>
      ) : null}
    </li>
  );
}

const ON: SwitchPreference = { autoSwitch: true, account: null };

function SwitchRows({ rows }: { rows: { service: Service; held: Account[] }[] }) {
  const preferences = useSwitchPreferences();
  if (!preferences.data) return null;
  return (
    <ul
      className="divide-border-light border-border-light divide-y rounded-lg border px-4"
      data-testid="switch-accounts"
    >
      {rows.map(({ service, held }) => (
        <SwitchRow
          key={service}
          service={service}
          held={held}
          preference={preferences.data.preferences?.[service] ?? ON}
        />
      ))}
    </ul>
  );
}

/**
 * Whether a limit on one of the person's accounts moves their messages and coding agents to another one, per plan. Nothing at all, and
 * nothing asked of the service, for a plan the person holds fewer than two accounts of: there is nothing to switch to.
 */
export function SwitchAccounts({ accounts }: { accounts: readonly Account[] }) {
  const rows = SERVICES.map((service) => ({ service, held: heldOf(accounts, service) })).filter(
    ({ held }) => held.length >= 2,
  );
  return rows.length === 0 ? null : <SwitchRows rows={rows} />;
}
