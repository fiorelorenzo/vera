import { useMemo } from 'react';
import { Trash2 } from 'lucide-react';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { tagText } from './tags';
import { cleanMemoryText, shortId, splitMemoryText, whenBeyond } from './text';
import type { MemoryParts } from './text';
import { groupByPeriod } from './periods';
import type { Period } from './periods';
import type { MemoryItem, MemoryProvenance, MemoryType } from './types';
import { cn, formatWhen } from '~/utils';
import { useRecoilValue } from 'recoil';
import store from '~/store';

/** Hue only on state (the brief): amber for what the bank's defence redacted, neutral for the rest. */
const NEUTRAL = 'bg-status-neutral-subtle text-status-neutral';
const AMBER =
  'bg-[rgb(var(--amber-800)/0.1)] text-[rgb(var(--amber-800))] dark:bg-[rgb(var(--amber-500)/0.16)] dark:text-[rgb(var(--amber-500))]';

export const TYPE_LABEL_KEY: Record<MemoryType, TranslationKeys> = {
  world: 'com_memory_type_world',
  experience: 'com_memory_type_experience',
  observation: 'com_memory_type_observation',
};

/** The kind of memory: an outline, since it is a label and not a state. */
export function TypeChip({ type }: { type: MemoryType }) {
  const localize = useLocalize();
  return (
    <span
      data-testid="memory-type"
      data-type={type}
      className="border-border-medium text-text-primary inline-flex items-center rounded-md border px-2 py-0.5 text-xs leading-4 font-medium whitespace-nowrap"
    >
      {localize(TYPE_LABEL_KEY[type])}
    </span>
  );
}

function Chip({
  className,
  children,
  testId,
}: {
  className: string;
  children: string;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center rounded-md px-2 py-1 text-xs leading-4 font-semibold whitespace-nowrap ${className}`}
    >
      {children}
    </span>
  );
}

/**
 * The line that says where the item came from and when. A fact names the note it was retained
 * from, an observation the memories it was built from; an item with neither says so instead of
 * naming something.
 */
export function ProvenanceLine({
  provenance,
  when = true,
}: {
  provenance: MemoryProvenance;
  /** Off where the moment it was saved is given a row of its own. */
  when?: boolean;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const pieces: React.ReactNode[] = [];
  const retained = (iso: string | null) =>
    iso && when ? (
      <time key="when" dateTime={iso}>
        {localize('com_memory_prov_retained', { when: formatWhen(iso, lang) })}
      </time>
    ) : null;

  if (provenance.kind === 'document') {
    pieces.push(retained(provenance.retainedAt));
    pieces.push(
      <span key="note">
        {localize('com_memory_prov_note_one')}{' '}
        <code className="font-mono">{shortId(provenance.documentId)}</code>
      </span>,
    );
    if (provenance.context) {
      pieces.push(
        <span key="context">
          {localize('com_memory_prov_context', { context: cleanMemoryText(provenance.context) })}
        </span>,
      );
    }
  } else if (provenance.kind === 'derived') {
    pieces.push(
      <span key="count">
        {localize(
          provenance.sourceCount === 1
            ? 'com_memory_prov_derived_one'
            : 'com_memory_prov_derived_other',
          { count: provenance.sourceCount },
        )}
      </span>,
    );
    if (provenance.documents.length > 0) {
      const more = provenance.documentCount - provenance.documents.length;
      pieces.push(
        <span key="notes">
          {localize(
            provenance.documentCount === 1
              ? 'com_memory_prov_note_one'
              : 'com_memory_prov_note_other',
          )}{' '}
          {provenance.documents.map((doc, index) => (
            <span key={doc.documentId}>
              {index > 0 ? ', ' : ''}
              <code className="font-mono">{shortId(doc.documentId)}</code>
            </span>
          ))}
          {more > 0 ? ` +${more}` : ''}
        </span>,
      );
    }
    pieces.push(retained(provenance.retainedAt));
  } else {
    pieces.push(
      <span key="none" data-testid="memory-provenance-none">
        {localize('com_memory_prov_none')}
      </span>,
    );
  }

  const shown = pieces.filter(Boolean);
  return (
    <p
      data-testid="memory-provenance"
      data-kind={provenance.kind}
      className="text-text-secondary flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs"
    >
      <span className="sr-only">{localize('com_memory_prov_label')}</span>
      {shown.map((piece, index) => (
        <span key={index}>{piece}</span>
      ))}
    </p>
  );
}

/**
 * The facts of a memory's text on a card, one short piece each, then why it matters on a line of its own: a list-only or group memory has no
 * other place to read it. Everything wraps, nothing is cut.
 */
export function MemoryFacts({ parts, at }: { parts: MemoryParts; at: string | null }) {
  const localize = useLocalize();
  const facts = (
    [
      ['com_memory_map_detail_when', whenBeyond(parts.when, at)],
      ['com_memory_fact_where', parts.where],
      ['com_memory_fact_involving', parts.involving],
      ['com_memory_fact_why', parts.why],
    ] as const
  ).filter(([, value]) => value !== undefined);
  return facts.map(([name, value]) => (
    <span
      key={name}
      data-testid="memory-fact"
      className={cn(
        'text-text-secondary max-w-full min-w-0 text-xs break-words',
        name === 'com_memory_fact_why' && 'basis-full',
      )}
    >
      {localize(name)}: {value}
    </span>
  ));
}

function MemoryCard({
  item,
  group,
  onRemove,
}: {
  item: MemoryItem;
  group: boolean;
  onRemove?: (item: MemoryItem) => void;
}) {
  const localize = useLocalize();
  const flagged = item.redacted || item.invalidated || item.edited;
  const parts = splitMemoryText(item.text);
  return (
    <li
      data-testid="memory-card"
      className="border-border-medium bg-surface-primary rounded-xl border p-4 md:p-5"
    >
      <div className="flex items-start gap-2">
        <p
          dir="auto"
          className="text-text-primary min-w-0 flex-1 text-base leading-relaxed text-pretty break-words whitespace-pre-wrap"
        >
          {parts.sentence}
        </p>
        {item.removable && onRemove != null ? (
          <div className="-mt-2 -mr-2 shrink-0">
            <RowMenu
              subject={parts.sentence.slice(0, 40)}
              testId="memory-menu"
              items={[
                {
                  id: 'remove',
                  icon: Trash2,
                  label: localize('com_memory_remove'),
                  destructive: true,
                  onSelect: () => onRemove(item),
                },
              ]}
            />
          </div>
        ) : null}
      </div>
      {item.tags.length > 0 ? (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={localize('com_memory_tags')}>
          {item.tags.map((tag) => (
            <li
              key={tag}
              title={cleanMemoryText(tag)}
              className="border-border-light text-text-secondary rounded-md border px-2 py-0.5 font-mono text-xs"
            >
              {tagText(tag, localize)}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-2">
        {group ? (
          <span className="text-text-secondary text-xs" data-testid="memory-group-origin">
            {localize('com_memory_group_origin')}
            {item.addedBy
              ? ` \u00b7 ${localize('com_memory_added_by', { name: cleanMemoryText(item.addedBy) })}`
              : ''}
          </span>
        ) : null}
        {item.type ? <TypeChip type={item.type} /> : null}
        <MemoryFacts parts={parts} at={item.at} />
        <ProvenanceLine provenance={item.provenance} />
      </div>
      {flagged ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {item.redacted ? (
            <Chip className={AMBER} testId="memory-redacted">
              {localize('com_memory_flag_redacted')}
            </Chip>
          ) : null}
          {item.invalidated ? (
            <Chip className={NEUTRAL}>{localize('com_memory_flag_invalidated')}</Chip>
          ) : null}
          {item.edited ? (
            <Chip className={NEUTRAL}>{localize('com_memory_flag_edited')}</Chip>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** The day a card sits under is the one it shows: the day it is about when the record carries one, else the day it was saved. */
export const shownDate = (item: MemoryItem): string | null =>
  item.at ?? (item.provenance.kind === 'none' ? null : item.provenance.retainedAt);

function periodLabel(period: Period, localize: ReturnType<typeof useLocalize>): string {
  if (period.kind === 'today') return localize('com_memory_period_today');
  if (period.kind === 'yesterday') return localize('com_memory_period_yesterday');
  if (period.kind === 'week') return localize('com_memory_period_week');
  if (period.kind === 'month') return period.label ?? '';
  return localize('com_memory_period_none');
}

/** The cards in one column at every width, under a heading per period (today, this week, each month), newest first. */
export function MemoryCards({
  items,
  group = false,
  onRemove,
}: {
  items: MemoryItem[];
  group?: boolean;
  onRemove?: (item: MemoryItem) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const groups = useMemo(() => groupByPeriod(items, new Date(), lang, shownDate), [items, lang]);
  return (
    <div className="mt-5 flex flex-col gap-6" data-testid="memory-cards">
      {groups.map(({ period, items: inPeriod }) => (
        <section key={period.key} aria-labelledby={`memory-period-${period.key}`}>
          <h2
            id={`memory-period-${period.key}`}
            data-testid="memory-period"
            className="text-text-secondary mb-3 text-sm font-semibold"
          >
            {periodLabel(period, localize)}
          </h2>
          <ul className="flex flex-col gap-3">
            {inPeriod.map((item) => (
              <MemoryCard key={item.id} item={item} group={group} onRemove={onRemove} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
