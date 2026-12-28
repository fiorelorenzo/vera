import GuideHelp from '~/components/Guide/GuideHelp';
import { useEffect, useState } from 'react';
import { ClipboardCheck, Search } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { PageShell } from '~/components/PageShell';
import { LedgerCards, LedgerTable, STATE_LABEL_KEY, STATE_LOOK } from './LedgerRows';
import { useApprovalLedger } from './useApprovalLedger';
import WaitingSection from './WaitingSection';
import { LEDGER_STATES } from './types';
import type { LedgerState } from './types';
import { useLocalize } from '~/hooks';
import { cn, formatDay } from '~/utils';
import { useRecoilValue } from 'recoil';
import store from '~/store';

const SEARCH_DEBOUNCE_MS = 300;

/** The text colour of a state's icon in the filter: the same tone the chip's badge takes. */
const TONE_TEXT = {
  success: 'text-status-success',
  error: 'text-status-error',
  warning: 'text-status-warning',
  info: 'text-status-info',
  neutral: 'text-status-neutral',
} as const;

export default function ApprovalLedgerView() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const [state, setState] = useState<LedgerState | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const { data, isLoading, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useApprovalLedger({ state, q });

  const first = data?.pages[0];
  const rows = data?.pages.flatMap((page) => page.rows) ?? [];
  const filtered = state != null || q !== '';
  const nothingRecorded = first != null && first.counts.all === 0 && !filtered;
  const clearFilters = () => {
    setState(null);
    setSearch('');
    setQ('');
  };

  return (
    <PageShell
      title={localize('com_ledger_title')}
      width="wide"
      actions={<GuideHelp place="approvals" />}
    >
      <WaitingSection />

      <h2 className="text-base font-semibold">{localize('com_ledger_record')}</h2>
      <p className="text-text-secondary mt-1 text-sm">
        {localize(first?.scope === 'all' ? 'com_ledger_subtitle_all' : 'com_ledger_subtitle_own')}
      </p>

      <div className="mt-5 flex flex-col gap-3 lg:flex-row lg:items-center">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">{localize('com_ledger_search')}</span>
          <Search
            className="text-text-tertiary pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={localize('com_ledger_search')}
            maxLength={100}
            className="bg-surface-secondary h-11 rounded-xl pl-10"
          />
        </label>
        <div
          role="group"
          aria-label={localize('com_ledger_filter_label')}
          className="flex flex-wrap gap-2"
        >
          {(['all', ...LEDGER_STATES] as const).map((name) => {
            const selected = (name === 'all' ? null : name) === state;
            const look = name === 'all' ? null : STATE_LOOK[name];
            return (
              <button
                key={name}
                type="button"
                aria-pressed={selected}
                data-testid={`ledger-filter-${name}`}
                onClick={() => setState(name === 'all' ? null : name)}
                className={cn(
                  'text-text-primary inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-sm transition-colors',
                  'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
                  selected
                    ? 'border-border-heavy bg-surface-active-alt'
                    : 'border-border-medium bg-presentation hover:bg-surface-hover',
                )}
              >
                {look != null ? (
                  <look.icon
                    aria-hidden="true"
                    className={cn('h-3.5 w-3.5 shrink-0', TONE_TEXT[look.tone])}
                  />
                ) : null}
                {localize(name === 'all' ? 'com_ledger_filter_all' : STATE_LABEL_KEY[name])}
                <span className="font-semibold tabular-nums">{first?.counts[name] ?? 0}</span>
              </button>
            );
          })}
        </div>
      </div>

      {first?.startedAt ? (
        <p
          role="note"
          className="border-border-light bg-surface-secondary text-text-secondary mt-4 rounded-xl border px-4 py-3 text-sm"
        >
          {localize('com_ledger_note', { date: formatDay(first.startedAt, lang) })}
        </p>
      ) : null}

      {isLoading ? <Loading label={localize('com_ledger_loading')} /> : null}

      {isError ? (
        <div
          role="alert"
          className="border-status-error-border bg-status-error-subtle text-status-error mt-5 flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
        >
          <p>{localize('com_ledger_error')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
            {localize('com_ledger_retry')}
          </Button>
        </div>
      ) : null}

      {nothingRecorded ? (
        <div className="bg-surface-secondary mt-5 flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
          <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
            <ClipboardCheck className="h-7 w-7" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-base font-semibold text-balance">
            {localize('com_ledger_empty_title')}
          </h2>
          <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
            {localize('com_ledger_empty_body')}
          </p>
        </div>
      ) : null}

      {first != null && !nothingRecorded && rows.length === 0 ? (
        <div className="bg-surface-secondary text-text-secondary mt-5 flex flex-col items-start gap-3 rounded-xl px-4 py-6 text-sm">
          <p>{localize('com_ledger_no_match')}</p>
          <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
            {localize('com_ledger_clear')}
          </Button>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <>
          <p className="sr-only" role="status">
            {localize(rows.length === 1 ? 'com_ledger_shown_one' : 'com_ledger_shown_other', {
              count: rows.length,
            })}
          </p>
          <LedgerTable rows={rows} />
          <LedgerCards rows={rows} />
        </>
      ) : null}

      {hasNextPage ? (
        <Button
          type="button"
          variant="outline"
          className="mx-auto mt-8"
          onClick={() => fetchNextPage()}
          loading={isFetchingNextPage}
        >
          {isFetchingNextPage ? localize('com_ledger_loading') : localize('com_ledger_more')}
        </Button>
      ) : null}
    </PageShell>
  );
}
