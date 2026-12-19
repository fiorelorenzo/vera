import { Trash2 } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils/format';
import store from '~/store';
import { ProvenanceLine, TypeChip } from '../MemoryBrowser/MemoryCards';
import { cleanMemoryText } from '../MemoryBrowser/text';
import type { MemoryItem } from '../MemoryBrowser/types';
import { useMapMemory } from './useMemoryMap';
import { themeLabel } from './types';
import type { MemoryDetail } from './types';

const ROW =
  'grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-x-3 border-b border-border-light py-2.5 text-sm last:border-b-0';

/**
 * One memory in the docked panel (the sheet's "Il ricordo"): its words, its kind, when it is about, where it came from, the people and things it
 * names (each a way to its own map) and the memories that share them. Rimuovi is the list's own: the same menu item, the same confirmation.
 */
export default function MemoryDetailBody({
  id,
  onOpenMemory,
  onOpenEntity,
  onRemove,
}: {
  id: string;
  onOpenMemory: (id: string) => void;
  onOpenEntity: (entity: { id: string; name: string }, detail: MemoryDetail) => void;
  onRemove: (item: MemoryItem) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const query = useMapMemory(id);
  const detail = query.data;

  if (query.isLoading) {
    return <Loading label={localize('com_memory_loading')} />;
  }
  if (detail == null) {
    return (
      <p
        role="alert"
        className="text-text-secondary px-5 py-6 text-sm"
        data-testid="memory-detail-gone"
      >
        {localize(query.isError ? 'com_memory_map_detail_error' : 'com_memory_map_detail_gone')}
      </p>
    );
  }
  const words = cleanMemoryText(detail.text);
  return (
    <article className="flex flex-col gap-5 px-5 py-5" data-testid="memory-detail">
      <header className="flex items-start justify-between gap-2">
        <h2 className="text-base font-semibold">{localize('com_memory_map_detail_title')}</h2>
        {detail.removable ? (
          <div className="-mt-2 -mr-2 shrink-0">
            <RowMenu
              subject={words.slice(0, 40)}
              testId="memory-detail-menu"
              items={[
                {
                  id: 'remove',
                  icon: Trash2,
                  label: localize('com_memory_remove'),
                  destructive: true,
                  onSelect: () => onRemove(detail),
                },
              ]}
            />
          </div>
        ) : null}
      </header>
      <p
        dir="auto"
        data-testid="memory-detail-text"
        className="text-text-primary text-base leading-relaxed text-pretty break-words whitespace-pre-wrap"
      >
        {words}
      </p>
      <dl className="flex flex-col">
        {detail.type ? (
          <div className={ROW}>
            <dt className="text-text-secondary">{localize('com_memory_map_detail_type')}</dt>
            <dd>
              <TypeChip type={detail.type} />
            </dd>
          </div>
        ) : null}
        {detail.at ? (
          <div className={ROW}>
            <dt className="text-text-secondary">{localize('com_memory_map_detail_when')}</dt>
            <dd>
              <time dateTime={detail.at}>{formatWhen(detail.at, lang)}</time>
            </dd>
          </div>
        ) : null}
        {detail.theme ? (
          <div className={ROW}>
            <dt className="text-text-secondary">{localize('com_memory_map_detail_theme')}</dt>
            <dd className="break-words">
              {themeLabel(detail.theme.name, localize('com_memory_map_theme_other'))}
            </dd>
          </div>
        ) : null}
        <div className={ROW}>
          <dt className="text-text-secondary">{localize('com_memory_map_detail_source')}</dt>
          <dd>
            <ProvenanceLine provenance={detail.provenance} />
          </dd>
        </div>
      </dl>
      {detail.tags.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={localize('com_memory_tags')}>
          {detail.tags.map((tag) => (
            <li
              key={tag}
              className="border-border-light text-text-secondary rounded-md border px-2 py-0.5 font-mono text-xs"
            >
              {cleanMemoryText(tag)}
            </li>
          ))}
        </ul>
      ) : null}
      {detail.entities.length > 0 ? (
        <section aria-labelledby={`detail-entities-${id}`}>
          <h3 id={`detail-entities-${id}`} className="mb-2 text-sm font-semibold">
            {localize('com_memory_map_detail_entities')}
          </h3>
          <ul className="flex flex-wrap gap-2">
            {detail.entities.map((entity) => (
              <li key={entity.id}>
                <button
                  type="button"
                  data-testid="memory-detail-entity"
                  onClick={() => onOpenEntity(entity, detail)}
                  className="border-border-medium bg-presentation duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary inline-flex min-h-9 items-center rounded-lg border px-3 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
                >
                  {entity.name}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {detail.related.length > 0 ? (
        <section aria-labelledby={`detail-related-${id}`}>
          <h3 id={`detail-related-${id}`} className="mb-1 text-sm font-semibold">
            {localize('com_memory_map_detail_related')}
          </h3>
          <ul className="divide-border-light flex flex-col divide-y">
            {detail.related.map((one) => (
              <li key={one.id}>
                <button
                  type="button"
                  data-testid="memory-detail-related"
                  onClick={() => onOpenMemory(one.id)}
                  className="duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary flex w-full flex-col items-start gap-1.5 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                >
                  <span dir="auto" className="text-text-primary line-clamp-3 text-sm break-words">
                    {cleanMemoryText(one.text)}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {one.type ? <TypeChip type={one.type} /> : null}
                    {one.at ? (
                      <time dateTime={one.at} className="text-text-secondary text-xs">
                        {formatWhen(one.at, lang)}
                      </time>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}
