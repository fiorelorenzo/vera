import useIsPerson from '~/utils/person';
import { useId } from 'react';
import { CircleCheck, KeyRound, OctagonAlert, Trash2 } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { cn, formatDay } from '~/utils';
import { useLocalize } from '~/hooks';
import { Callout, FormRow, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import type { KeyProvider, OwnKey } from './types';
import { useRemoveKey } from './useAccounts';

/** Why the service refused a key it tried, by its code (`own-keys.mjs`): said in the person's language, never in the provider's words. */
const REFUSED: Record<string, TranslationKeys> = {
  own_key_auth: 'com_ui_accounts_key_error_auth',
  own_key_no_credit: 'com_ui_accounts_key_error_no_credit',
  own_key_rate_limited: 'com_ui_accounts_key_error_rate_limited',
  own_key_not_found: 'com_ui_accounts_key_error_not_found',
  own_key_server: 'com_ui_accounts_key_error_server',
  own_key_refused: 'com_ui_accounts_key_error_refused',
  own_key_unreachable: 'com_ui_accounts_key_error_unreachable',
};

/** The mark of a key, on the tile a plan's mark sits on. */
export function KeyMark() {
  return (
    <span
      aria-hidden="true"
      className="border-border-light bg-surface-secondary text-text-primary flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
    >
      <KeyRound className="h-5 w-5" />
    </span>
  );
}

/** One key of the person's own: its provider, whether their chats spend it and why not, and its removal. */
export function KeyRow({
  own,
  lang,
  onRemove,
}: {
  own: OwnKey;
  lang?: string;
  onRemove: (own: OwnKey) => void;
}) {
  const t = useLocalize();
  const name = t('com_ui_accounts_key_name', { provider: own.label });
  const on = own.state === 'ok';
  const Icon = on ? CircleCheck : OctagonAlert;
  const added = formatDay(own.addedAt, lang);
  let state: TranslationKeys = 'com_ui_accounts_key_ok';
  if (!on) {
    state =
      own.reason === 'changed'
        ? 'com_ui_accounts_key_off_changed'
        : 'com_ui_accounts_key_off_permission';
  }
  return (
    <li className="flex flex-col gap-3 py-4" data-testid="own-key-row">
      <div className="flex items-start gap-3">
        <KeyMark />
        <div className="min-w-0 flex-1">
          <p className="text-text-primary text-sm font-semibold break-words">{name}</p>
          <p className="text-text-secondary text-xs">
            {t('com_ui_accounts_key_added', { date: added })}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-mr-2 h-11 w-11 shrink-0"
          aria-label={t('com_ui_accounts_remove_named', { name })}
          onClick={() => onRemove(own)}
        >
          <Trash2 aria-hidden="true" className="h-5 w-5" />
        </Button>
      </div>
      <p
        className={cn(
          'flex items-start gap-1.5 text-sm',
          on ? 'text-status-success' : 'text-status-warning',
        )}
      >
        <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="text-text-secondary">{t(state)}</span>
      </p>
    </li>
  );
}

export function RemoveKeyDialog({ own, onClose }: { own: OwnKey; onClose: () => void }) {
  const t = useLocalize();
  const remove = useRemoveKey();
  const person = useIsPerson();
  const name = t('com_ui_accounts_key_name', { provider: own.label });
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('com_ui_accounts_remove_heading', { name })}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {t('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            loading={remove.isLoading}
            onClick={() => remove.mutate(own.provider, { onSuccess: onClose })}
          >
            {t('com_ui_accounts_key_remove_confirm')}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>{t('com_ui_accounts_key_remove_what')}</li>
        <li>{t(person ? 'com_person_key_remove_then' : 'com_ui_accounts_key_remove_then')}</li>
      </ul>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}

/** The step where the key is pasted: what happens to it, the field, and why it was refused. */
export function KeyPaste({
  provider,
  value,
  onChange,
  onSubmit,
  error,
}: {
  provider: KeyProvider;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  error: unknown;
}) {
  const t = useLocalize();
  const id = useId();
  const code = (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
  const refused = code === undefined ? undefined : REFUSED[code];
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <FormRow
        htmlFor={id}
        label={t('com_ui_accounts_key_label', { provider: provider.label })}
        help={t('com_ui_accounts_key_input_help')}
      >
        <Input
          id={id}
          className="h-11"
          type="password"
          autoComplete="new-password"
          value={value}
          aria-describedby={`${id}-help`}
          onChange={(event) => onChange(event.target.value)}
        />
      </FormRow>
      {error ? (
        <Callout tone="error" role="alert">
          {refused ? t(refused) : problemText(error) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </form>
  );
}
