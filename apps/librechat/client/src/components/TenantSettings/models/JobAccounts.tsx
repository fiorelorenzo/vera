import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { accountName } from '../accounts/ops';
import type { Account } from '../accounts/types';
import { useAccountAccess } from '../accounts/useAccounts';
import { Callout, Checklist, ENTER } from '../ui';
import { problemText } from '../useTenantSettings';
import { ALL_MODELS } from './grants';
import { SERVICE_NAME as PLAN_NAME } from './kindUi';
import type { Service } from './kinds';
import { serviceHolder } from './services';
import type { HolderId } from './services';

/** An account as a person tells it apart: its name, and its email when that is a different thing. */
export const accountLabel = (account: Account): string => {
  const name = accountName(account);
  return account.email && account.email !== name ? `${name} (${account.email})` : name;
};

/**
 * The plan accounts that spend for one service: a tick per account of its plan, saved at once through the accounts' own access call (it
 * is a service call, not a staged edit, like the Manage panel of an account). Ticking adds a grant of every model to `service:<id>` on that
 * account and leaves everyone else on it as they were.
 */
export function JobAccounts({
  holder: heldBy,
  name,
  plan,
  accounts,
  canGive,
  onDone,
}: {
  /** The service that holds the accounts for the job. */
  holder: HolderId;
  name: string;
  plan: Service;
  accounts: readonly Account[];
  canGive: boolean;
  onDone: () => void;
}) {
  const t = useLocalize();
  const give = useAccountAccess();
  const holder = serviceHolder(heldBy);
  const mine = accounts.filter((account) => account.service === plan);
  const held = mine
    .filter((account) => account.grants?.some((grant) => grant.who === holder))
    .map((a) => a.id);
  const [chosen, setChosen] = useState<string[]>(held);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const changed = mine.filter(
    (account) => chosen.includes(account.id) !== held.includes(account.id),
  );

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      for (const account of changed) {
        const others = (account.grants ?? []).filter((entry) => entry.who !== holder);
        await give.mutateAsync({
          id: account.id,
          grants: chosen.includes(account.id)
            ? [...others, { who: holder, models: [ALL_MODELS] }]
            : others,
        });
      }
      onDone();
    } catch (error) {
      setFailure(error);
      setBusy(false);
    }
  };

  return (
    <div className={cn('flex flex-col gap-2', ENTER)}>
      {!canGive ? (
        <Callout tone="info">{t('com_tenant_settings_models_roles_denied')}</Callout>
      ) : null}
      <Checklist
        legend={t('com_tenant_settings_services_manage_legend', { name })}
        help={t('com_tenant_settings_services_manage_help')}
        options={mine.map((account) => ({
          value: account.id,
          label: accountLabel(account),
          hint: t(PLAN_NAME[account.service]),
        }))}
        value={chosen}
        onChange={setChosen}
        disabled={!canGive}
        empty={t('com_tenant_settings_services_manage_empty')}
      />
      {chosen.length === 0 && mine.length > 0 ? (
        <Callout tone="warn">{t('com_tenant_settings_services_manage_none')}</Callout>
      ) : null}
      {failure ? (
        <Callout tone="error">{problemText(failure) || t('com_tenant_settings_error')}</Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="submit"
          className="min-h-11"
          loading={busy}
          disabled={!canGive || changed.length === 0}
          onClick={save}
        >
          {t('com_tenant_settings_services_accounts_save')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={onDone}>
          {t('com_tenant_settings_models_done')}
        </Button>
      </div>
    </div>
  );
}
