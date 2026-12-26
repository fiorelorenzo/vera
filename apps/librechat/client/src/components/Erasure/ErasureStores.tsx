import type { ErasureRecord } from './erasure';
import { STORE_KEY, STORE_STATE_KEY, detailKey } from './erasure';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Each store of one erasure and how it went; a failure says why. */
export function ErasureStores({ record }: { record: ErasureRecord }) {
  const localize = useLocalize();
  return (
    <ul className="divide-border-light divide-y text-sm">
      {record.stores.map((store) => {
        const sentence = store.detail ? detailKey(store.detail) : null;
        return (
          <li
            key={store.id}
            className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5"
          >
            <span className="min-w-0">{localize(STORE_KEY(store.id))}</span>
            <span
              className={cn(
                store.state === 'failed' ? 'text-status-error font-medium' : 'text-text-secondary',
              )}
            >
              {localize(STORE_STATE_KEY(store.state))}
            </span>
            {store.detail ? (
              <span className="text-text-secondary w-full text-xs break-words">
                {sentence ? localize(sentence) : store.detail}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
