import { Link } from 'react-router-dom';
import type { PublishedArtifact } from './types';
import { lifetimeOf } from './retention';
import ArtifactDelete from './ArtifactDelete';
import ArtifactThumb from './ArtifactThumb';
import { useLocalize } from '~/hooks';
import { cn, formatDay, formatWhen } from '~/utils';
import { useRecoilValue } from 'recoil';
import store from '~/store';

const NEW = 'border-status-success-border bg-status-success-subtle text-status-success';
const NEUTRAL = 'border-border-medium bg-surface-secondary text-text-secondary';

function Badge({
  className,
  children,
  testId,
}: {
  className: string;
  children: string;
  testId: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-2 py-px text-[11px] leading-4 font-semibold',
        className,
      )}
    >
      {children}
    </span>
  );
}

function ArtifactRow({
  item,
  retentionDays,
  noticeDays,
  now,
  lang,
}: {
  item: PublishedArtifact;
  retentionDays: number;
  noticeDays: number;
  now: number;
  lang: string;
}) {
  const localize = useLocalize();
  const life = lifetimeOf(item, { retentionDays, noticeDays }, now);
  const when = formatWhen(item.createdAt, lang);

  return (
    <li className="relative">
      <Link
        to={`/artifacts/${item.slug}`}
        data-testid={`artifact-${item.slug}`}
        className={cn(
          'border-border-light hover:bg-surface-hover focus-visible:ring-text-primary flex items-center gap-3 rounded-lg border-b px-2 py-3 no-underline transition-colors focus-visible:ring-2 focus-visible:outline-none md:gap-4',
          item.role === 'owner' && 'pr-14',
        )}
      >
        <ArtifactThumb slug={item.slug} createdAt={item.createdAt} hasThumb={item.hasThumb} />
        <span className="min-w-0 flex-1">
          <span className="text-text-primary block text-[13.5px] leading-5 font-semibold text-balance md:text-sm">
            {item.title}
          </span>
          <span className="text-text-secondary mt-0.5 block text-xs leading-4 font-normal [overflow-wrap:anywhere] md:text-[12.5px]">
            {[
              item.project,
              localize('com_artifacts_meta_asked', { when }),
              item.by ? localize('com_artifacts_meta_by', { by: item.by }) : '',
            ]
              .filter(Boolean)
              .join(' \u00b7 ')}
          </span>
          {item.total > 0 || item.role === 'reader' || item.shared === true ? (
            <span className="mt-1 flex flex-wrap gap-1.5">
              {item.total > 0 ? (
                <Badge testId="artifact-answers" className={item.complete ? NEW : NEUTRAL}>
                  {localize('com_artifacts_answered', {
                    answered: item.answered,
                    total: item.total,
                  })}
                </Badge>
              ) : null}
              {item.role === 'reader' || item.shared === true ? (
                <Badge testId="artifact-shared" className={NEUTRAL}>
                  {localize(
                    item.role === 'reader'
                      ? 'com_artifacts_shared_with_you'
                      : 'com_artifacts_shared',
                  )}
                </Badge>
              ) : null}
            </span>
          ) : null}
          {life != null ? (
            <span
              data-testid="artifact-expiry"
              className={cn(
                'mt-0.5 block text-xs',
                life.warn ? 'text-status-warning font-medium' : 'text-text-secondary font-normal',
              )}
            >
              {localize('com_artifacts_expires_on', {
                date: formatDay(life.expiresAtMs, lang),
              })}
            </span>
          ) : null}
        </span>
        {!item.seen ? (
          <Badge testId="artifact-new" className={NEW}>
            {localize('com_artifacts_new')}
          </Badge>
        ) : null}
      </Link>
      {item.role === 'owner' ? (
        <ArtifactDelete
          slug={item.slug}
          title={item.title}
          compact
          className="absolute top-1/2 right-2 -translate-y-1/2"
        />
      ) : null}
    </li>
  );
}

/** The open artifacts, newest first. Each row says when it expires, in amber in its last days. */
export default function ArtifactList({
  items,
  retentionDays,
  noticeDays,
  now = Date.now(),
}: {
  items: PublishedArtifact[];
  retentionDays: number;
  noticeDays: number;
  now?: number;
}) {
  const lang = useRecoilValue(store.lang);
  return (
    <ul className="flex flex-col" data-testid="artifact-list">
      {items.map((item) => (
        <ArtifactRow
          key={item.slug}
          item={item}
          retentionDays={retentionDays}
          noticeDays={noticeDays}
          now={now}
          lang={lang}
        />
      ))}
    </ul>
  );
}
