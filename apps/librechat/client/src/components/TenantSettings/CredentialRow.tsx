import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import { parseUsedBy, readableName, serverTitleOf } from './labels';
import { DANGER, SAVE } from './ui';
import { problemText, useRemoveCredential, useSetCredential } from './useTenantSettings';
import type { CredentialRow as Row } from './types';
import { formatWhen } from '~/utils';

function TypeValue({
  row,
  title,
  onDone,
}: {
  row: Row;
  title: string;
  onDone: (value: string | null) => void;
}) {
  const localize = useLocalize();
  const [value, setValue] = useState('');
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        const sent = value;
        setValue('');
        onDone(sent);
      }}
    >
      <Input
        type="password"
        autoComplete="new-password"
        aria-label={localize('com_tenant_settings_cred_value', { name: title })}
        className="border-border-medium bg-surface-secondary h-11 min-w-0 flex-1 rounded-lg border"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button type="submit" disabled={value.trim() === ''} className={SAVE}>
        {localize(row.set ? 'com_tenant_settings_cred_replace' : 'com_tenant_settings_cred_add')}
      </Button>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        onClick={() => {
          setValue('');
          onDone(null);
        }}
      >
        {localize('com_ui_cancel')}
      </Button>
    </form>
  );
}

function ConfirmRemove({ onYes, onNo }: { onYes: () => void; onNo: () => void }) {
  const localize = useLocalize();
  return (
    <>
      <span className="self-center text-sm">{localize('com_tenant_settings_cred_remove_ask')}</span>
      <Button variant="outline" className={DANGER} onClick={onYes}>
        {localize('com_ui_yes')}
      </Button>
      <Button variant="outline" className="min-h-11" onClick={onNo}>
        {localize('com_ui_no')}
      </Button>
    </>
  );
}

type Mode = 'idle' | 'typing' | 'confirm';

/**
 * One credential: set or not set, replace, remove. The value is typed into a password field, sent once and cleared the
 * moment the request is made; it is never rendered, kept in state after the request, or put in a URL, and the service has
 * no way to return it.
 */
export function CredentialRow({
  row,
  canWrite,
  title,
  servers = [],
  lang = 'en',
}: {
  row: Row;
  canWrite: boolean;
  /** What to call the key in words ("Sign-in key"), where its own name is a code the person never needs to see. */
  title?: string;
  /** The configuration's connectors, to name what uses the key by its title. */
  servers?: Array<Record<string, any>>;
  lang?: string;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [mode, setMode] = useState<Mode>('idle');
  const set = useSetCredential();
  const remove = useRemoveCredential();
  const error = set.error ?? remove.error;
  const busy = set.isLoading || remove.isLoading;
  const look = row.set ? LOOK.done : LOOK.attention;
  // What the key is called: the caller's words, else the connector it opens ("Linear Seaview: key"), else its name made readable.
  const used = row.usedBy.map(parseUsedBy).find((use) => use.kind === 'server');
  const name =
    title ??
    (used?.kind === 'server'
      ? localize('com_tenant_settings_cred_title_of', {
          name: serverTitleOf(servers, used.name, lang),
        })
      : readableName(row.ref));

  let actions: JSX.Element | null = null;
  if (row.signIn) {
    actions = (
      <p className="text-text-secondary text-xs">{localize('com_tenant_settings_login_cred')}</p>
    );
  } else if (!row.editable) {
    // Why, in words: the installation keeps this one, in a folder of its own or among its own services; it works and is not the head's to change.
    actions = (
      <p className="text-text-secondary text-xs">
        {localize(
          row.shared ? 'com_tenant_settings_cred_managed_file' : 'com_tenant_settings_cred_managed',
        )}
      </p>
    );
  } else if (canWrite && mode === 'typing') {
    actions = (
      <TypeValue
        row={row}
        title={name}
        onDone={(sent) => {
          setMode('idle');
          if (sent !== null) {
            set.mutate({ ref: row.ref, value: sent });
          }
        }}
      />
    );
  } else if (canWrite) {
    actions = (
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => setMode('typing')}
        >
          {row.set
            ? localize('com_tenant_settings_cred_replace')
            : localize('com_tenant_settings_cred_add')}
        </Button>
        {row.set && mode === 'idle' ? (
          <Button
            variant="outline"
            className={DANGER}
            disabled={busy}
            onClick={() => setMode('confirm')}
          >
            {localize('com_tenant_settings_cred_remove')}
          </Button>
        ) : null}
        {mode === 'confirm' ? (
          <ConfirmRemove
            onYes={() => {
              setMode('idle');
              remove.mutate(row.ref);
            }}
            onNo={() => setMode('idle')}
          />
        ) : null}
      </div>
    );
  }

  return (
    <li
      className="border-border-light flex flex-col gap-2 border-b py-3"
      data-testid={`credential-${row.ref}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium" title={row.ref}>
          {name}
        </span>
        <StatusBadge
          {...look}
          label={
            row.set
              ? localize('com_tenant_settings_cred_set')
              : localize('com_tenant_settings_cred_unset')
          }
        />
        {row.updatedAt ? (
          <span className="text-text-secondary text-xs">
            {formatWhen(row.updatedAt, i18n.language)}
          </span>
        ) : null}
      </div>
      {row.usedBy.length > 0 ? (
        <p className="text-text-secondary text-xs">
          {localize('com_tenant_settings_cred_used_by')}{' '}
          {row.usedBy
            .map((entry) => {
              const use = parseUsedBy(entry);
              if (use.kind === 'server') return serverTitleOf(servers, use.name, lang);
              if (use.kind === 'signin') return localize('com_tenant_settings_cred_use_signin');
              if (use.kind === 'notifications') {
                return localize('com_tenant_settings_cred_use_notifications');
              }
              return use.text;
            })
            .join(', ')}
        </p>
      ) : null}
      {actions}
      {error ? (
        <p role="alert" className="text-status-error text-sm">
          {problemText(error) || localize('com_tenant_settings_error')}
        </p>
      ) : null}
    </li>
  );
}
