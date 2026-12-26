/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The person's own Claude and ChatGPT plan accounts in their Account settings: sign one in, see how much of its 5-hour and weekly
 * windows is used, remove it. A turn on a plan model spends only the account of the person whose turn it is, so this is where a person
 * connects theirs. The list is the Settings area's (`TenantSettings/accounts`); the head returns nobody else's accounts to a member.
 */
import { useRecoilValue } from 'recoil';
import AccountsPanel from '~/components/TenantSettings/accounts/AccountsPanel';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function PlanAccounts() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <div className="flex flex-col gap-4" data-testid="plan-accounts">
      <p className="text-text-secondary text-sm">{localize('com_ui_accounts_text')}</p>
      <AccountsPanel lang={lang} />
    </div>
  );
}
