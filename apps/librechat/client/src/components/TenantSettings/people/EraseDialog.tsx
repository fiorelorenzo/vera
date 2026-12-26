import { useState } from 'react';
import { Button, Input, Label } from '@librechat/client';
import { ErasureFacts } from '~/components/Erasure/ErasureFacts';
import { ErasureStores } from '~/components/Erasure/ErasureStores';
import { erasureProblemKey, useErasePerson } from '~/components/Erasure/erasure';
import { Callout, StepDialog } from '../ui';
import { useLocalize } from '~/hooks';

type Props = {
  open: boolean;
  onClose: () => void;
  email: string;
};

/**
 * Erasing one person: what goes, what is passed on and what stays, confirmed by typing their address. The parent mounts it with a new
 * `key` per opening, so nothing typed or answered carries over.
 */
export function EraseDialog({ open, onClose, email }: Props) {
  const t = useLocalize();
  const erase = useErasePerson();
  const [typed, setTyped] = useState('');
  const record = erase.data?.erasure;
  const confirmed = typed.trim().toLowerCase() === email.toLowerCase();

  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : onClose())}
      title={t('com_erase_member_title')}
      stepTitle={email}
      step={0}
      steps={1}
      footer={
        record ? (
          <Button type="button" variant="approve" className="min-h-11" onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
              {t('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={erase.isLoading}
              disabled={!confirmed}
              onClick={() => erase.mutate({ email, confirm: typed })}
            >
              {t('com_erase_member_confirm')}
            </Button>
          </>
        )
      }
    >
      {record ? (
        <>
          <Callout tone={record.state === 'done' ? 'ok' : 'warn'} role="status">
            {t(record.state === 'done' ? 'com_erase_member_done' : 'com_erase_member_running')}
          </Callout>
          <ErasureStores record={record} />
        </>
      ) : (
        <>
          <p className="text-sm">{t('com_erase_member_ask', { email })}</p>
          <ErasureFacts />
          <Callout tone="warn">{t('com_erase_no_undo')}</Callout>
          <div>
            <Label className="mb-1 block text-sm font-medium" htmlFor="erase-confirm">
              {t('com_erase_type', { email })}
            </Label>
            <Input
              id="erase-confirm"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          {erase.error ? (
            <Callout tone="error" role="alert">
              {t(erasureProblemKey(erase.error))}
            </Callout>
          ) : null}
        </>
      )}
    </StepDialog>
  );
}
