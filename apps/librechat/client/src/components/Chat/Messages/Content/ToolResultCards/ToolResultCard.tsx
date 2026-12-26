import { Component, createContext, useMemo, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { useRecoilValue } from 'recoil';
import { ChevronRight } from 'lucide-react';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { parseToolResultCard } from './index';
import type { ToolResultCardData, ToolResultCardItem } from './index';
import type { CalendarCardData, CalendarEvent } from './calendar';
import type { LinearCardData, LinearIssueRow, LinearStatusType } from './linear';
import { stripeAmountScale } from './stripe';
import type { StripeCardData, StripeRow, StripeTone } from './stripe';
import { cn, logger, formatCalendarDay, formatDay, formatMoney } from '~/utils';
import MarkdownLite from '../MarkdownLite';
import type { CodeReportData } from './codeReport';
import { Reveal } from '~/components/Chat/Reveal';
import store from '~/store';

type Localize = (key: TranslationKeys, options?: Record<number, string | number>) => string;

/**
 * True below a group or phase that already draws the cards of the calls it holds outside its
 * fold, so the same call is not drawn twice when the group is open.
 */
export const ToolResultCardsHoistedContext = createContext(false);

function useCardLocale(): string | undefined {
  const lang = useRecoilValue(store.lang);
  return useMemo(() => {
    try {
      return Intl.getCanonicalLocales(lang)[0];
    } catch {
      return undefined;
    }
  }, [lang]);
}

type Tone = StripeTone;

const TONE_CLASS: Record<Tone, string> = {
  success: 'border-status-success-border bg-status-success-subtle text-status-success',
  info: 'border-status-info-border bg-status-info-subtle text-status-info',
  warning: 'border-status-warning-border bg-status-warning-subtle text-status-warning',
  error: 'border-status-error-border bg-status-error-subtle text-status-error',
  neutral: 'border-status-neutral-border bg-status-neutral-subtle text-status-neutral',
};

const LINEAR_TONE: Record<LinearStatusType, Tone> = {
  triage: 'info',
  backlog: 'neutral',
  unstarted: 'neutral',
  started: 'warning',
  completed: 'success',
  canceled: 'error',
  unknown: 'neutral',
};

function Chip({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex max-w-full items-center rounded-md border px-1.5 py-0.5 text-xs leading-4 font-medium ${TONE_CLASS[tone]}`}
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

const LINK_CLASS =
  'font-medium !text-text-primary underline decoration-border-heavy decoration-1 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

/** The only link in a card. `href` has already passed an https and host allowlist in the parser. */
function TextLink({ text, url }: { text: string; url?: string }) {
  const localize = useLocalize();
  if (url == null) {
    return <span className="text-text-primary font-medium [overflow-wrap:anywhere]">{text}</span>;
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {text}
      <span className="sr-only"> ({localize('com_ui_card_new_tab')})</span>
    </a>
  );
}

function CardFrame({
  title,
  count,
  testId,
  meta,
  children,
}: {
  title: string;
  count: number;
  testId: string;
  /** Stated once next to the count, e.g. the time zone of an agenda. */
  meta?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className="not-prose border-border-light bg-surface-primary text-text-primary my-2 overflow-hidden rounded-lg border"
    >
      <header className="border-border-medium flex items-baseline gap-2 border-b px-3 py-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <span className="text-text-secondary text-xs tabular-nums">{count}</span>
        {meta != null && (
          <span
            className="text-text-secondary ml-auto text-xs tabular-nums"
            data-testid="card-meta"
          >
            {meta}
          </span>
        )}
      </header>
      {children}
    </div>
  );
}

function Note({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p
      data-testid={testId}
      className="border-border-light text-text-secondary border-t px-3 py-2 text-xs"
    >
      {children}
    </p>
  );
}

function MoreNotes({
  total,
  shown,
  hasMore,
  localize,
}: {
  total: number;
  shown: number;
  hasMore: boolean;
  localize: Localize;
}) {
  return (
    <>
      {total > shown && (
        <Note testId="card-more">{localize('com_ui_card_more_rows', { 0: total - shown })}</Note>
      )}
      {hasMore && <Note testId="card-more-pages">{localize('com_ui_card_more_pages')}</Note>}
    </>
  );
}

/* ------------------------------------------------------------------ Linear */

const PRIORITY_KEY: Record<1 | 2 | 3 | 4, TranslationKeys> = {
  1: 'com_ui_card_priority_1',
  2: 'com_ui_card_priority_2',
  3: 'com_ui_card_priority_3',
  4: 'com_ui_card_priority_4',
};

const PRIORITY_CLASS: Record<1 | 2 | 3 | 4, string> = {
  1: 'font-medium text-status-error',
  2: 'font-medium text-status-warning',
  3: 'text-text-secondary',
  4: 'text-text-secondary',
};

const LINEAR_GRID =
  'min-[760px]:grid min-[760px]:grid-cols-[5.5rem_minmax(0,1fr)_7rem_5rem_8rem_6rem]';
const WIDE_CELL = 'min-[760px]:border-l min-[760px]:border-border-light min-[760px]:px-3';
const FIRST_CELL = 'min-[760px]:pr-3';
const LAST_CELL = 'min-[760px]:pr-0';

function LinearRow({
  row,
  locale,
  localize,
}: {
  row: LinearIssueRow;
  locale: string | undefined;
  localize: Localize;
}) {
  const priority =
    row.priority != null && row.priority > 0 ? (row.priority as 1 | 2 | 3 | 4) : undefined;
  return (
    <div
      role="row"
      data-testid="linear-row"
      className={`border-border-light flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-3 last:border-b-0 ${LINEAR_GRID} min-[760px]:gap-x-0`}
    >
      <span
        role="cell"
        className={`text-text-secondary text-xs whitespace-nowrap tabular-nums min-[760px]:text-sm ${FIRST_CELL}`}
        data-testid="linear-identifier"
      >
        {row.identifier}
      </span>
      <span
        role="cell"
        className={`order-first min-w-0 basis-full text-sm min-[760px]:order-none min-[760px]:basis-auto ${WIDE_CELL}`}
      >
        <TextLink text={row.title} url={row.url} />
        {row.labels.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1" data-testid="linear-labels">
            {row.labels.map((label, index) => (
              <span
                key={`${label}-${index}`}
                className="border-border-light text-text-secondary max-w-full truncate rounded border px-1.5 text-xs leading-5"
              >
                {label}
              </span>
            ))}
            {row.labelsMore > 0 && (
              <span className="text-text-secondary px-1 text-xs leading-5">+{row.labelsMore}</span>
            )}
          </span>
        )}
      </span>
      <span
        role="cell"
        className={`min-w-0 ${WIDE_CELL} ${row.status ? '' : 'max-[759px]:hidden'}`}
      >
        {row.status && (
          <Chip tone={LINEAR_TONE[row.statusType]} title={row.status}>
            {row.status}
          </Chip>
        )}
      </span>
      <span
        role="cell"
        className={`text-xs min-[760px]:text-sm ${WIDE_CELL} ${priority ? PRIORITY_CLASS[priority] : 'max-[759px]:hidden'}`}
      >
        {priority ? localize(PRIORITY_KEY[priority]) : ''}
      </span>
      <span
        role="cell"
        className={`text-text-secondary min-w-0 truncate text-xs min-[760px]:text-sm ${WIDE_CELL} ${row.assignee ? '' : 'max-[759px]:hidden'}`}
        title={row.assignee}
      >
        {row.assignee}
      </span>
      <span
        role="cell"
        className={`text-text-secondary text-xs tabular-nums min-[760px]:text-right min-[760px]:text-sm ${WIDE_CELL} ${LAST_CELL} ${row.updatedAt != null ? '' : 'max-[759px]:hidden'}`}
      >
        {row.updatedAt != null ? formatDay(row.updatedAt, locale) : ''}
      </span>
    </div>
  );
}

function LinearIssuesCard({
  data,
  locale,
  localize,
}: {
  data: LinearCardData;
  locale: string | undefined;
  localize: Localize;
}) {
  const headers: TranslationKeys[] = [
    'com_ui_card_col_issue',
    'com_ui_card_col_title',
    'com_ui_card_col_status',
    'com_ui_card_col_priority',
    'com_ui_card_col_assignee',
    'com_ui_card_col_updated',
  ];
  return (
    <CardFrame title={localize('com_ui_card_linear')} count={data.total} testId="linear-card">
      <div role="table">
        <div
          role="row"
          className={`border-border-medium bg-surface-secondary text-text-secondary border-b px-3 py-2 text-xs font-medium max-[759px]:sr-only ${LINEAR_GRID} min-[760px]:gap-x-0`}
        >
          {headers.map((key, index) => (
            <span
              key={key}
              role="columnheader"
              className={`${index > 0 ? WIDE_CELL : FIRST_CELL} ${index === headers.length - 1 ? `min-[760px]:text-right ${LAST_CELL}` : ''}`}
            >
              {localize(key)}
            </span>
          ))}
        </div>
        <div role="rowgroup">
          {data.rows.map((row, index) => (
            <LinearRow
              key={`${row.identifier}-${index}`}
              row={row}
              locale={locale}
              localize={localize}
            />
          ))}
        </div>
      </div>
      <MoreNotes
        total={data.total}
        shown={data.rows.length}
        hasMore={data.hasNextPage}
        localize={localize}
      />
    </CardFrame>
  );
}

/* ---------------------------------------------------------------- Calendar */

function EventRow({
  event,
  baseOffset,
  locale,
  localize,
}: {
  event: CalendarEvent;
  baseOffset?: string;
  locale: string | undefined;
  localize: Localize;
}) {
  const spansDays = event.endDate !== event.startDate;
  const offsetNote =
    event.offset != null && event.offset !== baseOffset ? `UTC${event.offset}` : undefined;
  return (
    <li
      data-testid="agenda-event"
      className="border-border-light grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 border-b px-3 py-2.5 last:border-b-0"
    >
      <span className="text-text-secondary text-sm tabular-nums">
        {event.allDay ? (
          <Chip tone="neutral">{localize('com_ui_card_all_day')}</Chip>
        ) : (
          <>
            <span className="text-text-primary block whitespace-nowrap">
              {event.startTime} &ndash; {event.endTime}
            </span>
            {spansDays && (
              <span className="block text-xs">
                {localize('com_ui_card_until', {
                  0: formatCalendarDay(event.endDate, locale, 'short'),
                })}
              </span>
            )}
            {offsetNote != null && <span className="block text-xs">{offsetNote}</span>}
          </>
        )}
      </span>
      <span className="min-w-0 text-sm">
        <TextLink text={event.title} url={event.url} />
        {event.allDay && spansDays && (
          <span className="text-text-secondary block text-xs">
            {localize('com_ui_card_until', {
              0: formatCalendarDay(event.endDate, locale, 'short'),
            })}
          </span>
        )}
      </span>
    </li>
  );
}

function CalendarAgendaCard({
  data,
  locale,
  localize,
}: {
  data: CalendarCardData;
  locale: string | undefined;
  localize: Localize;
}) {
  return (
    <CardFrame
      title={localize('com_ui_card_calendar')}
      count={data.total}
      testId="calendar-card"
      meta={data.baseOffset != null ? `UTC${data.baseOffset}` : undefined}
    >
      {data.days.map((day) => (
        <section key={day.date} data-testid="agenda-day" data-date={day.date}>
          <p className="border-border-light bg-surface-secondary text-text-secondary border-b px-3 py-1.5 text-xs font-medium first-letter:uppercase">
            {formatCalendarDay(day.date, locale, 'long')}
          </p>
          <ul>
            {day.events.map((event, index) => (
              <EventRow
                key={`${event.startDate}-${event.startTime ?? 'day'}-${index}`}
                event={event}
                baseOffset={data.baseOffset}
                locale={locale}
                localize={localize}
              />
            ))}
          </ul>
        </section>
      ))}
      <MoreNotes total={data.total} shown={data.shown} hasMore={false} localize={localize} />
    </CardFrame>
  );
}

/* ------------------------------------------------------------------ Stripe */

const STRIPE_TITLE_KEY: Record<StripeCardData['object'], TranslationKeys> = {
  subscription: 'com_ui_card_stripe_subscription',
  invoice: 'com_ui_card_stripe_invoice',
  customer: 'com_ui_card_stripe_customer',
  charge: 'com_ui_card_stripe_charge',
  payment_intent: 'com_ui_card_stripe_payment_intent',
};

const STRIPE_MAIN_KEY: Record<StripeCardData['object'], TranslationKeys> = {
  subscription: 'com_ui_card_col_customer',
  invoice: 'com_ui_card_col_invoice',
  customer: 'com_ui_card_col_customer',
  charge: 'com_ui_card_col_payment',
  payment_intent: 'com_ui_card_col_payment',
};

const STRIPE_DETAIL_KEY: Record<StripeCardData['object'], TranslationKeys> = {
  subscription: 'com_ui_card_col_plan',
  invoice: 'com_ui_card_col_customer',
  customer: 'com_ui_card_col_email',
  charge: 'com_ui_card_col_customer',
  payment_intent: 'com_ui_card_col_customer',
};

const STRIPE_STATUS_KEY: Record<string, TranslationKeys> = {
  active: 'com_ui_card_stripe_status_active',
  trialing: 'com_ui_card_stripe_status_trialing',
  past_due: 'com_ui_card_stripe_status_past_due',
  unpaid: 'com_ui_card_stripe_status_unpaid',
  canceled: 'com_ui_card_stripe_status_canceled',
  incomplete: 'com_ui_card_stripe_status_incomplete',
  incomplete_expired: 'com_ui_card_stripe_status_incomplete_expired',
  paused: 'com_ui_card_stripe_status_paused',
  draft: 'com_ui_card_stripe_status_draft',
  open: 'com_ui_card_stripe_status_open',
  paid: 'com_ui_card_stripe_status_paid',
  void: 'com_ui_card_stripe_status_void',
  uncollectible: 'com_ui_card_stripe_status_uncollectible',
  succeeded: 'com_ui_card_stripe_status_succeeded',
  pending: 'com_ui_card_stripe_status_pending',
  failed: 'com_ui_card_stripe_status_failed',
  processing: 'com_ui_card_stripe_status_processing',
  requires_payment_method: 'com_ui_card_stripe_status_requires_payment_method',
  requires_confirmation: 'com_ui_card_stripe_status_requires_confirmation',
  requires_action: 'com_ui_card_stripe_status_requires_action',
  requires_capture: 'com_ui_card_stripe_status_requires_capture',
};

const STRIPE_INTERVAL_KEY: Record<string, TranslationKeys> = {
  day: 'com_ui_card_per_day',
  week: 'com_ui_card_per_week',
  month: 'com_ui_card_per_month',
  year: 'com_ui_card_per_year',
};

const STRIPE_EVERY_KEY: Record<string, TranslationKeys> = {
  day: 'com_ui_card_every_n_days',
  week: 'com_ui_card_every_n_weeks',
  month: 'com_ui_card_every_n_months',
  year: 'com_ui_card_every_n_years',
};

const STRIPE_DATE_KEY: Record<NonNullable<StripeRow['date']>['kind'], TranslationKeys | null> = {
  created: null,
  due: 'com_ui_card_date_due',
  renews: 'com_ui_card_date_renews',
  ends: 'com_ui_card_date_ends',
  ended: 'com_ui_card_date_ended',
};

const STRIPE_FLAG_KEY: Record<StripeRow['flags'][number], TranslationKeys> = {
  cancelAtPeriodEnd: 'com_ui_card_flag_cancel_at_period_end',
  refunded: 'com_ui_card_flag_refunded',
  delinquent: 'com_ui_card_flag_delinquent',
  test: 'com_ui_card_flag_test',
};

/** An amount in a Stripe currency's minor units, written in the reader's locale. */
export function formatMinorAmount(
  minor: number,
  currency: string,
  locale: string | undefined,
): string {
  const { scale, digits } = stripeAmountScale(currency);
  const value = minor / 10 ** scale;
  try {
    return formatMoney(value, currency.toUpperCase(), locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  } catch {
    return `${value.toFixed(digits)} ${currency.toUpperCase()}`;
  }
}

const STRIPE_WIDE_FULL =
  'min-[760px]:grid min-[760px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_9rem_9.5rem_9rem]';
const STRIPE_WIDE_SHORT =
  'min-[760px]:grid min-[760px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_8rem]';

function StripeRowView({
  row,
  full,
  locale,
  localize,
}: {
  row: StripeRow;
  full: boolean;
  locale: string | undefined;
  localize: Localize;
}) {
  const dateKey = row.date != null ? STRIPE_DATE_KEY[row.date.kind] : null;
  let dateText = '';
  if (row.date != null) {
    const formatted = formatDay(row.date.ms, locale);
    dateText = dateKey != null ? localize(dateKey, { 0: formatted }) : formatted;
  }
  const statusKey =
    row.status != null && Object.hasOwn(STRIPE_STATUS_KEY, row.status)
      ? STRIPE_STATUS_KEY[row.status]
      : undefined;
  const intervalKey =
    row.amount?.interval != null && Object.hasOwn(STRIPE_INTERVAL_KEY, row.amount.interval)
      ? STRIPE_INTERVAL_KEY[row.amount.interval]
      : undefined;
  const intervalCount = row.amount?.intervalCount ?? 1;
  let intervalText: string | undefined;
  if (intervalKey != null) {
    intervalText =
      intervalCount === 1
        ? localize(intervalKey)
        : localize(STRIPE_EVERY_KEY[row.amount?.interval ?? ''], { 0: intervalCount });
  }
  return (
    <div
      role="row"
      data-testid="stripe-row"
      className={`border-border-light flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-3 last:border-b-0 ${full ? STRIPE_WIDE_FULL : STRIPE_WIDE_SHORT} min-[760px]:gap-x-0`}
    >
      <span
        role="cell"
        className={`order-first min-w-0 basis-full text-sm min-[760px]:basis-auto ${FIRST_CELL}`}
      >
        <TextLink text={row.title} url={row.url} />
        <span className="text-text-secondary block text-xs [overflow-wrap:anywhere] tabular-nums">
          {row.id}
        </span>
      </span>
      <span
        role="cell"
        className={`text-text-secondary min-w-0 text-xs [overflow-wrap:anywhere] min-[760px]:text-sm ${WIDE_CELL} ${row.detail ? '' : 'max-[759px]:hidden'}`}
      >
        {row.detail}
      </span>
      {full && (
        <span
          role="cell"
          className={`text-text-primary text-sm tabular-nums min-[760px]:text-right ${WIDE_CELL} ${row.amount ? '' : 'max-[759px]:hidden'}`}
          data-testid="stripe-amount"
        >
          {row.amount != null && (
            <>
              {formatMinorAmount(row.amount.minor, row.amount.currency, locale)}
              {intervalText != null && (
                <span className="text-text-secondary text-xs"> {intervalText}</span>
              )}
            </>
          )}
        </span>
      )}
      {full && (
        <span
          role="cell"
          className={`flex min-w-0 flex-wrap gap-1 ${WIDE_CELL} ${row.status || row.flags.length > 0 ? '' : 'max-[759px]:hidden'}`}
        >
          {row.status != null && (
            <Chip tone={row.tone ?? 'neutral'} title={row.status}>
              {statusKey != null ? localize(statusKey) : row.status}
            </Chip>
          )}
          {row.flags.map((flag) => (
            <Chip
              key={flag}
              tone={flag === 'test' || flag === 'delinquent' ? 'warning' : 'neutral'}
            >
              {localize(STRIPE_FLAG_KEY[flag])}
            </Chip>
          ))}
        </span>
      )}
      <span
        role="cell"
        className={`text-text-secondary text-xs tabular-nums min-[760px]:text-sm ${WIDE_CELL} ${LAST_CELL} ${dateText ? '' : 'max-[759px]:hidden'}`}
      >
        {dateText}
        {!full &&
          row.flags.map((flag) => (
            <span key={flag} className="ml-2">
              <Chip tone={flag === 'test' || flag === 'delinquent' ? 'warning' : 'neutral'}>
                {localize(STRIPE_FLAG_KEY[flag])}
              </Chip>
            </span>
          ))}
      </span>
    </div>
  );
}

function StripeListCard({
  data,
  locale,
  localize,
}: {
  data: StripeCardData;
  locale: string | undefined;
  localize: Localize;
}) {
  const full = data.object !== 'customer';
  const headers: TranslationKeys[] = full
    ? [
        STRIPE_MAIN_KEY[data.object],
        STRIPE_DETAIL_KEY[data.object],
        'com_ui_card_col_amount',
        'com_ui_card_col_status',
        'com_ui_card_col_date',
      ]
    : [STRIPE_MAIN_KEY[data.object], STRIPE_DETAIL_KEY[data.object], 'com_ui_card_col_date'];
  const title = localize(STRIPE_TITLE_KEY[data.object]);
  return (
    <CardFrame title={title} count={data.total} testId="stripe-card">
      <div role="table">
        <div
          role="row"
          className={`border-border-medium bg-surface-secondary text-text-secondary border-b px-3 py-2 text-xs font-medium max-[759px]:sr-only ${full ? STRIPE_WIDE_FULL : STRIPE_WIDE_SHORT} min-[760px]:gap-x-0`}
        >
          {headers.map((key, index) => (
            <span
              key={key}
              role="columnheader"
              className={`${index > 0 ? WIDE_CELL : FIRST_CELL} ${full && index === 2 ? 'min-[760px]:text-right' : ''} ${index === headers.length - 1 ? LAST_CELL : ''}`}
            >
              {localize(key)}
            </span>
          ))}
        </div>
        <div role="rowgroup">
          {data.rows.map((row, index) => (
            <StripeRowView
              key={`${row.id}-${index}`}
              row={row}
              full={full}
              locale={locale}
              localize={localize}
            />
          ))}
        </div>
      </div>
      <MoreNotes
        total={data.total}
        shown={data.rows.length}
        hasMore={data.hasMore}
        localize={localize}
      />
      <Note testId="stripe-unverified">{localize('com_ui_card_stripe_unverified')}</Note>
    </CardFrame>
  );
}

/* ------------------------------------------------------------- Code report */

/** Folded until asked for: the answer under it already says what matters, and the chat stays light. */
function CodeReportCard({ data }: { data: CodeReportData }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  return (
    <div
      data-testid="code-report"
      className="border-border-light bg-surface-primary text-text-primary my-2 overflow-hidden rounded-lg border"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="hover:bg-surface-hover focus-visible:ring-ring-primary flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn('icon-sm shrink-0 transition-transform', open && 'rotate-90')}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {localize('com_ui_research_report')}
        </span>
      </button>
      {open && (
        <div className="markdown prose message-content light border-border-light text-text-primary w-full max-w-none border-t px-3 py-2 break-words">
          <MarkdownLite content={data.body} />
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- Boundary */

/** A card that throws while drawing must not take the message down: it draws nothing instead. */
export class CardErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    logger.error('ToolResultCard failed to render', error, info.componentStack);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Draws one parsed result; these card kinds are the only ones that exist. */
export function ToolResultCardView({ data }: { data: ToolResultCardData }) {
  const localize = useLocalize() as Localize;
  const locale = useCardLocale();
  switch (data.kind) {
    case 'linear':
      return <LinearIssuesCard data={data} locale={locale} localize={localize} />;
    case 'calendar':
      return <CalendarAgendaCard data={data} locale={locale} localize={localize} />;
    case 'stripe':
      return <StripeListCard data={data} locale={locale} localize={localize} />;
    case 'codeReport':
      return <CodeReportCard data={data} />;
    default:
      return null;
  }
}

/**
 * The card for one finished tool call, or nothing. Fails closed: a name no card exists for, an
 * output no parser recognises or a parser that throws all render nothing, and the raw output
 * block shows exactly as before.
 */
export function ToolResultCard({
  name,
  output,
  callId,
}: {
  name: string;
  output?: string | null;
  /** The call's id: the key its card is revealed by. */
  callId?: string;
}) {
  const data = useMemo(() => {
    try {
      return parseToolResultCard(name, output);
    } catch {
      return null;
    }
  }, [name, output]);
  if (data == null) {
    return null;
  }
  return (
    <Reveal ids={[callId && `card:${callId}`]}>
      <CardErrorBoundary>
        <ToolResultCardView data={data} />
      </CardErrorBoundary>
    </Reveal>
  );
}

/** Several finished calls' cards in a row, for a group or phase that hoists them out of its fold. */
export function ToolResultCards({ items }: { items: ToolResultCardItem[] }) {
  if (items.length === 0) {
    return null;
  }
  return (
    <>
      {items.map((item) => (
        <ToolResultCard key={item.key} name={item.name} output={item.output} callId={item.key} />
      ))}
    </>
  );
}
