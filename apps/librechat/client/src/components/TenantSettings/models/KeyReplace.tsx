import { useId, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL, SAVE } from '../ui';
import { problemText, useSaveChange } from '../useTenantSettings';
import { buildReplaceKeyRequest } from './ops';

/**
 * Replacing the key a provider already has. The value is typed into a password field, sent once in the `credentials` list of one change and
 * cleared the moment the request is made; it is never rendered, never staged (the foot bar and its review do not know it) and never put in
 * a URL. The service cannot return it.
 */
export function KeyReplace({
  kind,
  credential,
  revision,
  canKeys,
  hasValue,
  onJob,
}: {
  kind: string;
  /** The credential's own name, never shown. */
  credential: string;
  revision: string;
  canKeys: boolean;
  hasValue: boolean;
  onJob: (id: string) => void;
}) {
  const t = useLocalize();
  const save = useSaveChange();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [done, setDone] = useState(false);

  const submit = () => {
    const sent = value;
    setValue('');
    setOpen(false);
    setDone(false);
    save.mutate(buildReplaceKeyRequest(kind, credential, sent, revision), {
      onSuccess: (result) => {
        setDone(true);
        if (result.job) onJob(result.job.id);
      },
    });
  };

  if (!canKeys) {
    return (
      <p className="text-text-secondary text-xs">{t('com_tenant_settings_models_need_keys')}</p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {open ? (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor={id} className="sr-only">
            {t('com_tenant_settings_models_key_label')}
          </label>
          <Input
            id={id}
            type="password"
            autoComplete="new-password"
            className={`min-w-0 flex-1 ${CONTROL}`}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <Button type="submit" disabled={value.trim() === ''} className={SAVE}>
            {t('com_tenant_settings_models_key_save')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setValue('');
              setOpen(false);
            }}
          >
            {t('com_ui_cancel')}
          </Button>
        </form>
      ) : (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          disabled={save.isLoading}
          onClick={() => setOpen(true)}
        >
          {hasValue
            ? t('com_tenant_settings_models_key_replace')
            : t('com_tenant_settings_models_key_add')}
        </Button>
      )}
      {done && !save.error ? (
        <p role="status" className="text-text-secondary text-xs">
          {t('com_tenant_settings_models_key_done')}
        </p>
      ) : null}
      {save.error ? (
        <p role="alert" className="text-status-error text-sm">
          {problemText(save.error) || t('com_tenant_settings_error')}
        </p>
      ) : null}
    </div>
  );
}
