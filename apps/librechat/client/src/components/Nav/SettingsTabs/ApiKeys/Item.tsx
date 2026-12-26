import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import type { TAgentApiKeyListItem } from 'librechat-data-provider';
import { getExpiryStatus } from './utils';
import DeleteKeyDialog from './DeleteKeyDialog';
import { useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';
import { formatAgo, formatDay } from '~/utils';

type ItemProps = {
  apiKey: TAgentApiKeyListItem;
};

export default function Item({ apiKey }: ItemProps) {
  const localize = useLocalize();
  const lang = useLang();
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const status = getExpiryStatus(apiKey.expiresAt);

  return (
    <li className="group hover:bg-surface-secondary/50 flex items-start justify-between gap-3 px-4 py-3 transition-colors first:rounded-t-xl last:rounded-b-xl">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-text-primary truncate font-medium">{apiKey.name}</span>
          {status?.state === 'expired' && (
            <StatusBadge {...LOOK.failed} label={localize('com_ui_api_key_expired')} />
          )}
          {status?.state === 'expiring' && (
            <StatusBadge
              {...LOOK.waiting}
              tone="warning"
              label={
                status.days === 1
                  ? localize('com_ui_api_key_expires_in_day')
                  : localize('com_ui_api_key_expires_in_days', { 0: status.days })
              }
            />
          )}
        </div>
        <div className="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <code className="font-mono">{apiKey.keyPrefix}…</code>
          <span aria-hidden="true" className="text-text-tertiary">
            ·
          </span>
          <span>
            {apiKey.lastUsedAt
              ? localize('com_ui_api_key_last_used', { 0: formatAgo(apiKey.lastUsedAt, lang) })
              : localize('com_ui_api_key_never_used')}
          </span>
          {/* A key that closes on a date is not one that never ends. */}
          {apiKey.expiresAt || !apiKey.closesAt ? (
            <>
              <span aria-hidden="true" className="text-text-tertiary">
                ·
              </span>
              <span>
                {apiKey.expiresAt
                  ? localize('com_ui_api_key_expires_on', { 0: formatDay(apiKey.expiresAt, lang) })
                  : localize('com_ui_api_key_no_expiration')}
              </span>
            </>
          ) : null}
        </div>
        {apiKey.old ? (
          <p className="text-status-warning text-xs">
            {apiKey.closesAt
              ? localize('com_ui_api_key_old_closes', { 0: formatDay(apiKey.closesAt, lang) })
              : localize('com_ui_api_key_old', { 0: 30 })}
          </p>
        ) : null}
      </div>
      <Button
        ref={deleteButtonRef}
        variant="destructive-soft"
        size="icon"
        onClick={() => setDeleteOpen(true)}
        aria-label={localize('com_ui_api_key_delete_name', { 0: apiKey.name })}
        aria-haspopup="dialog"
        className="size-8 shrink-0 self-center"
      >
        <Trash2 className="icon-sm" aria-hidden="true" />
      </Button>
      <DeleteKeyDialog
        id={apiKey.id}
        name={apiKey.name}
        keyPrefix={apiKey.keyPrefix}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        triggerRef={deleteButtonRef}
      />
    </li>
  );
}
