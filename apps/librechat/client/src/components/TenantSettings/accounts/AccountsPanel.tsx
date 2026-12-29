import useIsPerson from '~/utils/person';
import { useMemo, useState } from 'react';
import { Plus, UserRoundCheck } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { useAccountAllowed, useNoPermissionText } from '~/hooks/Nav/useTenantSections';
import type { Service } from '../models/kinds';
import { AreaLoading, Callout, card } from '../ui';
import { AccountRow } from './AccountRow';
import { AddAccountDialog } from './AddAccountDialog';
import { KeyRow, RemoveKeyDialog } from './OwnKeys';
import { RemoveAccountDialog } from './RemoveAccountDialog';
import { SwitchAccounts } from './SwitchAccounts';
import { hasOthers, offeredServices, sortAccounts } from './ops';
import type { Account, OwnKey } from './types';
import { useAccounts } from './useAccounts';

/**
 * The plans this person may sign in to: those a `subscription` provider of is set up for their role (the head's model choices are
 * already cut down to the role, an administrator's included).
 */
export function useOfferedServices(): Service[] {
  const { data: startupConfig } = useGetStartupConfig();
  return useMemo(() => offeredServices(startupConfig?.modelChoices), [startupConfig?.modelChoices]);
}

/**
 * The person's own plan accounts (Claude and ChatGPT) and API keys in their Account settings. Each account says whether it works, whose it
 * is and how much of its 5-hour and weekly windows is used, each key whether their chats spend it; one can be added (a sign-in or a pasted
 * key, then done) or removed after a confirmation. A person sees the accounts they connected and the ones given to them, and their own keys;
 * the administrators' table of everyone's accounts, with who has each, is the merged Models area (`../models/AccountsTable`). Of another
 * person's keys an administrator is told only that they have one.
 */
export default function AccountsPanel({ lang }: { lang?: string }) {
  const t = useLocalize();
  const accounts = useAccounts();
  /* TENANT-ONLY: somebody only in a team has keys alone, and no role that gives them anything else. */
  const person = useIsPerson();
  const allowed = useAccountAllowed('plan');
  const noPermission = useNoPermissionText();
  const offered = useOfferedServices();
  const [adding, setAdding] = useState<{ service?: Service } | null>(null);
  const [removing, setRemoving] = useState<Account | null>(null);
  const [removingKey, setRemovingKey] = useState<OwnKey | null>(null);

  if (accounts.isLoading) return <AreaLoading />;
  if (accounts.isError || !accounts.data) {
    return (
      <div className="flex flex-col gap-3">
        <Callout tone="error" role="alert">
          {t('com_ui_accounts_unavailable')}
        </Callout>
        <div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => accounts.refetch()}
          >
            {t('com_ui_retry')}
          </Button>
        </div>
      </div>
    );
  }

  const { proxy, keys } = accounts.data;
  const list = sortAccounts(accounts.data.accounts);
  const showOwner = hasOthers(accounts.data);
  const plans = proxy.state === 'up' && allowed ? offered : [];
  const keyProviders = keys?.offered ?? [];
  const mine = keys?.mine ?? [];
  const holders = keys?.holders ?? [];
  const canAdd = plans.length > 0 || keyProviders.length > 0;
  /* The plans' own warnings are no news to someone who has and may add none. */
  const aboutPlans = offered.length > 0 || list.length > 0 || keys === undefined;
  const add = (
    <Button type="button" className="min-h-11" disabled={!canAdd} onClick={() => setAdding({})}>
      <Plus aria-hidden="true" className="mr-2 h-4 w-4" />
      {t(person ? 'com_person_key_add' : 'com_ui_accounts_add')}
    </Button>
  );

  return (
    <div className="flex flex-col gap-4" data-testid="accounts-panel">
      {allowed || keyProviders.length > 0 ? null : <Callout tone="info">{noPermission}</Callout>}
      {aboutPlans && proxy.state === 'off' ? (
        <Callout tone="warn">{t('com_ui_accounts_proxy_off')}</Callout>
      ) : null}
      {aboutPlans && proxy.state === 'down' ? (
        <Callout tone="error" role="alert">
          {t('com_ui_accounts_proxy_down')}
        </Callout>
      ) : null}
      {list.length === 0 && mine.length === 0 ? (
        <EmptyState
          icon={UserRoundCheck}
          title={t(person ? 'com_person_keys_empty_title' : 'com_ui_accounts_empty_title')}
          description={t(person ? 'com_person_keys_empty' : 'com_ui_accounts_empty')}
          action={add}
        />
      ) : (
        <>
          <div className="flex justify-end">{add}</div>
          <ul className={card}>
            {list.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                lang={lang}
                showOwner={showOwner}
                onRemove={setRemoving}
                onSignInAgain={(row) => setAdding({ service: row.service })}
              />
            ))}
            {mine.map((own) => (
              <KeyRow key={own.provider} own={own} lang={lang} onRemove={setRemovingKey} />
            ))}
          </ul>
          <SwitchAccounts accounts={list} />
        </>
      )}
      {holders.length > 0 ? (
        <p className="text-text-secondary text-xs break-words" data-testid="key-holders">
          {t('com_ui_accounts_key_holders', { names: holders.join(', ') })}
        </p>
      ) : null}
      {aboutPlans ? (
        <p className="text-text-secondary text-xs">{t('com_ui_accounts_note')}</p>
      ) : null}
      {adding ? (
        <AddAccountDialog
          offered={plans}
          keys={keyProviders}
          initialService={adding.service}
          onClose={() => setAdding(null)}
        />
      ) : null}
      {removing ? (
        <RemoveAccountDialog account={removing} onClose={() => setRemoving(null)} />
      ) : null}
      {removingKey ? (
        <RemoveKeyDialog own={removingKey} onClose={() => setRemovingKey(null)} />
      ) : null}
    </div>
  );
}
