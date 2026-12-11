import { Button } from '@librechat/client';
import { Logo } from '~/components/Logo';
import { useTranslation } from 'react-i18next';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useRemoveBrowser } from '../useBrowsers';
import type { BrowserProfile } from '../useBrowsers';
import { browserName } from './browserName';

/**
 * Removing a browser profile, after saying what goes with it: the sites it is signed in to are named, because their sign-ins are deleted
 * with the profile and nothing brings them back. The service has the last word (a connector that uses it, the operator's own, a person
 * signing in) and its refusal is shown in its words.
 */
export function RemoveProfileDialog({
  profile,
  onClose,
}: {
  profile: BrowserProfile;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const remove = useRemoveBrowser();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={localize('com_tenant_settings_browsers_remove_title', {
        name: browserName(profile, i18n.language),
      })}
      stepTitle={localize('com_tenant_settings_browsers_remove_step')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={remove.isLoading}
            onClick={() => remove.mutate(profile.name, { onSuccess: onClose })}
          >
            {localize('com_tenant_settings_browsers_remove_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">{localize('com_tenant_settings_browsers_remove_what')}</p>
      {profile.accounts.length > 0 ? (
        <>
          <p className="text-text-secondary text-sm">
            {localize('com_tenant_settings_browsers_remove_sites')}
          </p>
          <ul className="list-none space-y-1.5 p-0 text-sm">
            {profile.accounts.map((account) => (
              <li key={account.label} className="flex items-center gap-2 break-words">
                <Logo
                  logo={
                    account.host
                      ? { kind: 'profile-site', profile: profile.name, host: account.host }
                      : null
                  }
                  name={account.label}
                  hue={account.host ?? account.label}
                  size="sm"
                />
                <span className="min-w-0">{account.label}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-text-secondary text-sm">
          {localize('com_tenant_settings_browsers_remove_none')}
        </p>
      )}
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_browsers_remove_again')}
      </p>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
