import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { SERVICE_NAME } from '../models/kindUi';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { accountName } from './ops';
import type { Account } from './types';
import { useRemoveAccount } from './useAccounts';

/**
 * Removing an account, after saying what it does: the plan account is forgotten here and the sign-in is revoked at the proxy, and the
 * chats of whoever used it stop being able to spend it until it is added again. The service has the last word (a person may remove only
 * their own, an administrator anyone's) and its refusal is shown in its words.
 */
export function RemoveAccountDialog({
  account,
  onClose,
}: {
  account: Account;
  onClose: () => void;
}) {
  const t = useLocalize();
  const remove = useRemoveAccount();
  const name = accountName(account);
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('com_ui_accounts_remove_heading', { name })}
      stepTitle={t(SERVICE_NAME[account.service])}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {t('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={remove.isLoading}
            onClick={() => remove.mutate(account.id, { onSuccess: onClose })}
          >
            {t('com_ui_accounts_remove_confirm')}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>{t('com_ui_accounts_remove_what')}</li>
        {account.mine ? null : <li>{t('com_ui_accounts_remove_others')}</li>}
        <li>{t('com_ui_accounts_remove_again')}</li>
      </ul>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
