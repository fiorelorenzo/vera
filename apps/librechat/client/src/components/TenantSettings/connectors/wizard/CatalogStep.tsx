import { useId, useState } from 'react';
import { Globe } from 'lucide-react';
import { Button, Input, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { Loading } from '~/components/Loading';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { Callout, CONTROL } from '../../ui';
import type { CatalogEntry } from './api';
import { pick } from './common';

const HOW: Record<CatalogEntry['auth']['kind'], TranslationKeys> = {
  oauth: 'com_tenant_settings_cw_how_oauth',
  key: 'com_tenant_settings_cw_how_key',
  app: 'com_tenant_settings_cw_how_app',
  hosted: 'com_tenant_settings_gw_how',
  database: 'com_tenant_settings_pg_how',
  messaging: 'com_tenant_settings_mw_how',
};

const CARD =
  'flex min-h-11 w-full items-start gap-3 rounded-lg border p-3 text-left text-sm motion-safe:transition-colors motion-safe:duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2';

/**
 * The first step of the wizard from the list: a search over the cards of what the product supports (its logo, its name, one line of what
 * it lets the assistant do, how it signs in in words), one more card for an address when the person may add by address. An added one
 * reads "Added" and cannot be picked, except a Google account (LOR-800) and a PostgreSQL database (LOR-834): several of them are several runs,
 * so the card keeps saying "Added" with how many there are and can be picked again. A WhatsApp or Telegram account (LOR-937) is one per person: its card reads "Added" and is not picked again. The list that cannot load is an error with a retry, never an empty page.
 */
export function CatalogStep({
  entries,
  loading,
  failed,
  onRetry,
  chosen,
  onPick,
  lang,
  byAddress,
  canKeys,
}: {
  entries: CatalogEntry[] | undefined;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  chosen: string | null;
  onPick: (entry: CatalogEntry) => void;
  lang: string;
  /** Present when the person may also add by address: the last card. */
  byAddress?: () => void;
  /** Holds `credentials.write`: a connector that saves a key or an app's secret needs it. */
  canKeys: boolean;
}) {
  const localize = useLocalize();
  const search = useId();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = (entries ?? []).filter(
    (entry) =>
      needle === '' ||
      `${entry.name} ${pick(entry.summary, lang)} ${entry.host ?? ''}`
        .toLowerCase()
        .includes(needle),
  );

  if (loading) {
    return <Loading label={localize('com_tenant_settings_cw_catalog_loading')} />;
  }
  if (failed || !entries) {
    return (
      <div className="flex flex-col gap-3">
        <Callout icon tone="error" role="alert">
          {byAddress
            ? localize('com_tenant_settings_cw_catalog_failed_address')
            : localize('com_tenant_settings_cw_catalog_failed')}
        </Callout>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
            {localize('com_tenant_settings_retry')}
          </Button>
          {byAddress ? (
            <Button type="button" variant="outline" className="min-h-11" onClick={byAddress}>
              {localize('com_tenant_settings_cw_by_address')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="text-sm">{localize('com_tenant_settings_cw_choose_sentence')}</p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={search} className="sr-only">
          {localize('com_tenant_settings_cw_search')}
        </label>
        <Input
          id={search}
          type="search"
          className={CONTROL}
          autoComplete="off"
          placeholder={localize('com_tenant_settings_cw_search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <p aria-live="polite" className="sr-only">
        {localize('com_tenant_settings_cw_results', { count: shown.length })}
      </p>
      {shown.length === 0 ? (
        <p className="text-text-secondary text-sm">
          {entries.length === 0
            ? localize('com_tenant_settings_cw_catalog_empty')
            : localize('com_tenant_settings_cw_no_match', { query: query.trim() })}
        </p>
      ) : null}
      <ul className="grid gap-3 md:grid-cols-2">
        {shown.map((entry) => {
          const added = entry.added.length > 0;
          // An account of one's own (LOR-937) saves no key: the installation's Telegram application is an administrator's, entered elsewhere.
          const needsKeys =
            entry.auth.kind !== 'oauth' && entry.auth.kind !== 'messaging' && !canKeys;
          // Several accounts (LOR-800) and several databases (LOR-834) are several runs of the same wizard: those cards stay open once one is added.
          const several = entry.auth.kind === 'hosted' || entry.auth.kind === 'database';
          const blocked = (added && !several) || needsKeys;
          const on = chosen === entry.id;
          return (
            <li key={entry.id}>
              <button
                type="button"
                disabled={blocked}
                aria-pressed={on}
                data-testid={`catalog-${entry.id}`}
                className={cn(
                  CARD,
                  on ? 'border-border-heavy bg-surface-secondary' : 'border-border-light',
                  blocked ? 'cursor-not-allowed opacity-70' : 'hover:bg-surface-hover',
                )}
                onClick={() => onPick(entry)}
              >
                <Logo logo={{ kind: 'catalog', id: entry.id }} name={entry.name} hue={entry.id} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2">
                    <span className="font-semibold break-words">{entry.name}</span>
                    {added ? (
                      <StatusBadge
                        {...LOOK.done}
                        label={localize('com_tenant_settings_cw_added')}
                      />
                    ) : null}
                  </span>
                  <span className="text-text-secondary block text-xs">
                    {pick(entry.summary, lang)}
                  </span>
                  <span className="mt-1 block text-xs">{localize(HOW[entry.auth.kind])}</span>
                  {added && several ? (
                    <span className="text-text-secondary mt-1 block text-xs">
                      {localize(
                        entry.auth.kind === 'database'
                          ? 'com_tenant_settings_pg_card_count'
                          : 'com_tenant_settings_gw_card_count',
                        { count: entry.added.length },
                      )}
                    </span>
                  ) : null}
                  {needsKeys && (!added || several) ? (
                    <span className="text-text-secondary mt-1 block text-xs">
                      {localize('com_tenant_settings_cw_needs_keys')}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
        {byAddress && (needle === '' || shown.length === 0) ? (
          <li>
            <button
              type="button"
              data-testid="catalog-by-address"
              className={cn(CARD, 'border-border-light hover:bg-surface-hover')}
              onClick={byAddress}
            >
              <span
                aria-hidden="true"
                className="border-border-light bg-surface-tertiary inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border"
              >
                <Globe className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">
                  {localize('com_tenant_settings_cw_by_address')}
                </span>
                <span className="text-text-secondary block text-xs">
                  {localize('com_tenant_settings_cw_by_address_help')}
                </span>
              </span>
            </button>
          </li>
        ) : null}
      </ul>
    </>
  );
}
