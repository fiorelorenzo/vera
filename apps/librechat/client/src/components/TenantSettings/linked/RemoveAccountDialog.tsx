import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { removeAccount } from '../useLinkedAccounts';

/**
 * Removing one's own WhatsApp or Telegram account (LOR-937), in one request: the service signs the account out, deletes its session and
 * takes its server away, which is why it does not go through the generic connector removal. The job it returns is followed by the page's foot.
 */
export function RemoveAccountDialog({
  server,
  title,
  onClose,
  onJob,
}: {
  /** The account's server name. */
  server: string;
  /** What the person calls it: "WhatsApp". */
  title: string;
  onClose: () => void;
  onJob: (id: string) => void;
}) {
  const t = useLocalize();
  const queryClient = useQueryClient();
  const remove = useMutation(() => removeAccount(server), {
    onSuccess: (result) => {
      void queryClient.invalidateQueries(['tenant-settings']);
      onClose();
      if (result.job) onJob(result.job.id);
    },
  });
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('com_tenant_settings_connectors_remove_heading', { name: title })}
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
            onClick={() => remove.mutate()}
          >
            {t('com_tenant_settings_connectors_remove_confirm')}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>{t('com_connections_account_remove_signout', { name: title })}</li>
        <li>{t('com_connections_account_remove_what', { name: title })}</li>
        <li>{t('com_tenant_settings_connectors_restart')}</li>
      </ul>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
