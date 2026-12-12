import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL, Callout, FormRow, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useRenameBrowser } from '../useBrowsers';
import type { BrowserProfile } from '../useBrowsers';
import { browserName } from './browserName';

/** The longest name the service keeps (`MAX_LABEL` in `src/services/settings/browsers.mjs`). */
const MAX_LABEL = 60;

/**
 * Naming a browser (LOR-844). Only the display changes: the id voices and connectors use stays. An empty name goes back to the default, which is
 * the field's placeholder.
 */
export function RenameProfileDialog({
  profile,
  onClose,
}: {
  profile: BrowserProfile;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const rename = useRenameBrowser();
  const [label, setLabel] = useState(profile.label ?? '');
  const id = `browser-${profile.name}-rename`;
  const fallback = browserName({ ...profile, label: null }, i18n.language);
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={localize('com_tenant_settings_browsers_rename_title', {
        name: browserName(profile, i18n.language),
      })}
      stepTitle={localize('com_tenant_settings_browsers_rename_step')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={rename.isLoading}
            onClick={() => rename.mutate({ name: profile.name, label }, { onSuccess: onClose })}
          >
            {localize('com_ui_save')}
          </Button>
        </>
      }
    >
      <FormRow
        label={localize('com_tenant_settings_browsers_rename_label')}
        help={localize('com_tenant_settings_browsers_rename_help')}
        htmlFor={id}
      >
        <Input
          id={id}
          className={CONTROL}
          value={label}
          placeholder={fallback}
          maxLength={MAX_LABEL}
          autoComplete="off"
          onChange={(e) => setLabel(e.target.value)}
        />
      </FormRow>
      {rename.error ? (
        <Callout tone="error">
          {problemText(rename.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
