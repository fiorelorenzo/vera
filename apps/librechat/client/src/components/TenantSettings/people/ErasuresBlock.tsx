import { useState } from 'react';
import { Button } from '@librechat/client';
import { ErasureStores } from '~/components/Erasure/ErasureStores';
import {
  ERASURE_STATE_KEY,
  erasureProblemKey,
  isOver,
  useCancelErasure,
  useReleaseAddress,
  useRetryErasure,
  type ErasureList,
  type ErasureRecord,
} from '~/components/Erasure/erasure';
import { Block, Callout, card } from '../ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const day = (iso: string, language: string) =>
  new Intl.DateTimeFormat(language, { dateStyle: 'medium' }).format(new Date(iso));

function Record({ record, language }: { record: ErasureRecord; language: string }) {
  const t = useLocalize();
  const retry = useRetryErasure();
  const cancel = useCancelErasure();
  const release = useReleaseAddress();
  const error = retry.error ?? cancel.error ?? release.error;
  const [shown, setShown] = useState(false);
  const failed = record.stores.some((store) => store.state === 'failed');
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-[1_1_14rem]">
          <p className="truncate text-sm font-medium">{record.person}</p>
          <p className="text-text-secondary text-xs">
            {day(record.startedAt, language)} ·{' '}
            {t(record.by === 'self' ? 'com_erase_record_self' : 'com_erase_record_member')} ·{' '}
            <span className={cn(failed && 'text-status-error')}>
              {t(ERASURE_STATE_KEY(record.state))}
            </span>
          </p>
        </div>
        {isOver(record) ? null : (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={retry.isLoading}
            onClick={() => retry.mutate(record.ref)}
          >
            {t('com_erase_retry')}
          </Button>
        )}
        {record.cancellable ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={cancel.isLoading}
            onClick={() => cancel.mutate(record.ref)}
          >
            {t('com_erase_cancel')}
          </Button>
        ) : null}
        {record.releasable ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={release.isLoading}
            onClick={() => release.mutate(record.ref)}
          >
            {t('com_erase_release')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          aria-expanded={shown}
          onClick={() => setShown((value) => !value)}
        >
          {t(shown ? 'com_erase_hide' : 'com_erase_show')}
        </Button>
      </div>
      {record.cancellable ? (
        <p className="text-text-secondary mt-1 text-xs">{t('com_erase_cancel_help')}</p>
      ) : null}
      {record.releasable ? (
        <p className="text-text-secondary mt-1 text-xs">{t('com_erase_release_help')}</p>
      ) : null}
      {record.released && !isOver(record) ? (
        <p className="text-text-secondary mt-1 text-xs">{t('com_erase_released')}</p>
      ) : null}
      {error ? (
        <Callout tone="error" role="alert" className="mt-2">
          {t(erasureProblemKey(error))}
        </Callout>
      ) : null}
      {shown ? (
        <div className="mt-2">
          <ErasureStores record={record} />
        </div>
      ) : null}
    </li>
  );
}

/** The people whose access ended and still have data here, and the records of erasures, which name nobody. */
export function ErasuresBlock({
  list,
  language,
  onErase,
}: {
  list: ErasureList;
  language: string;
  onErase: (email: string) => void;
}) {
  const t = useLocalize();
  if (!list.available || (list.ended.length === 0 && list.erasures.length === 0)) {
    return null;
  }
  return (
    <Block title={t('com_erase_block_title')} help={t('com_erase_block_help')}>
      <ul className={card}>
        {list.ended.map((account) => (
          <li key={account.email} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
            <div className="min-w-0 flex-[1_1_14rem]">
              <p className="truncate text-sm font-medium">{account.email}</p>
              <p className="text-text-secondary text-xs">
                {t('com_erase_ended', { date: day(account.endedAt, language) })}
              </p>
            </div>
            <Button
              type="button"
              variant="reject"
              className="min-h-11"
              aria-label={t('com_erase_button_label', { email: account.email })}
              onClick={() => onErase(account.email)}
            >
              {t('com_erase_button')}
            </Button>
          </li>
        ))}
        {list.erasures.map((record) => (
          <Record key={record.ref} record={record} language={language} />
        ))}
      </ul>
    </Block>
  );
}
