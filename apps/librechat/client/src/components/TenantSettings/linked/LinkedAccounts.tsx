import { useState } from 'react';
import { StatusBadge } from '@librechat/client';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { Block, Callout } from '../ui';
import { Cell, Grid, GridRow } from '../models/Grid';
import { saveTelegramKey } from '../useLinkFlow';
import { TelegramKey } from './LinkSteps';
import { KIND_TITLE, LINKED_LOOK, LINKED_STATE_TEXT } from './ops';
import type { Account, LinkedAnswer } from './ops';

/**
 * The linked accounts block of the Connectors area (LOR-782, LOR-937): everyone's WhatsApp and Telegram accounts, read only. Each person links their own from the
 * Connections page, so an administrator sees here whose account it is and what state it is in, and links or removes none from here. The one thing the block may
 * do is take the installation's Telegram application (API id and hash), entered once for everybody, while an administrator who may save it finds it missing.
 */

function Row({ account }: { account: Account }) {
  const t = useLocalize();
  const name = KIND_TITLE[account.kind];
  return (
    <GridRow columns="linkedAll" testId={`linked-${account.server}`} state={account.state}>
      <Cell>
        <div className="flex min-w-0 items-center gap-3">
          <Logo logo={{ kind: 'catalog', id: account.kind }} name={name} hue={account.kind} />
          <span className="min-w-0 text-sm font-semibold break-words">{name}</span>
        </div>
      </Cell>
      <Cell label={t('com_tenant_settings_linked_col_owner')}>
        <span data-testid={`linked-${account.server}-owner`} className="text-sm break-all">
          {account.owner}
        </span>
      </Cell>
      <Cell label={t('com_tenant_settings_cw_col_state')}>
        <StatusBadge
          data-testid={`linked-${account.server}-state`}
          {...LINKED_LOOK[account.state]}
          label={t(LINKED_STATE_TEXT[account.state])}
        />
        {account.blocked === 'no-admin-key' ? (
          <p className="text-text-secondary mt-0.5 text-xs break-words">
            {t('com_tenant_settings_linked_note_blocked')}
          </p>
        ) : null}
      </Cell>
    </GridRow>
  );
}

/** The Telegram application of the installation, entered once by an administrator; the service starts every Telegram account with it. */
function ApplicationKey({ pending, onJob }: { pending: boolean; onJob: (id: string) => void }) {
  const t = useLocalize();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  if (saved || pending) {
    return <Callout tone="info">{t('com_tenant_settings_linked_key_starting')}</Callout>;
  }
  return (
    <TelegramKey
      canSave
      saving={saving}
      error={error}
      onSave={(apiId, apiHash) => {
        setSaving(true);
        setError(null);
        saveTelegramKey(apiId, apiHash)
          .then((answer) => {
            setSaved(true);
            onJob(answer.job.id);
          })
          .catch(setError)
          .finally(() => setSaving(false));
      }}
    />
  );
}

/** Hidden when there is nothing to show: no account and no application to save (or the read answered 404). */
export function LinkedAccountsBlock({
  answer,
  failed,
  onJob,
}: {
  answer: LinkedAnswer | undefined;
  failed: boolean;
  onJob: (id: string) => void;
}) {
  const t = useLocalize();
  if (failed) {
    return (
      <Block title={t('com_tenant_settings_linked_title')}>
        <Callout tone="error">{t('com_tenant_settings_linked_read_error')}</Callout>
      </Block>
    );
  }
  if (!answer) return null;
  const everyone = answer.accounts;
  const askKey = answer.telegram.needsKey && answer.telegram.canSaveKey;
  if (everyone.length === 0 && !askKey) return null;
  return (
    <Block
      title={t('com_tenant_settings_linked_title')}
      help={t('com_tenant_settings_linked_help')}
    >
      {askKey ? (
        <div data-testid="linked-key" className="mb-4">
          <ApplicationKey pending={answer.telegram.keyPending} onJob={onJob} />
        </div>
      ) : null}
      {everyone.length > 0 ? (
        <Grid
          label={t('com_tenant_settings_linked_title')}
          columns="linkedAll"
          testId="linked-grid"
          headers={[
            { id: 'name', label: t('com_tenant_settings_linked_col_account') },
            { id: 'owner', label: t('com_tenant_settings_linked_col_owner') },
            { id: 'state', label: t('com_tenant_settings_cw_col_state') },
          ]}
        >
          {everyone.map((account) => (
            <Row key={account.server} account={account} />
          ))}
        </Grid>
      ) : null}
    </Block>
  );
}
