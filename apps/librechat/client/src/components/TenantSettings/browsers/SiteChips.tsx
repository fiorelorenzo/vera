import { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { ENTER } from '../ui';
import { siteHost } from './wizardModel';
import type { BrowserProfile } from '../useBrowsers';

/** A site is a quiet chip with its logo and name; it is not a state, so it takes no status colour. */
const CHIP =
  'inline-flex max-w-full items-center gap-1.5 rounded border border-border-light bg-surface-secondary px-2 py-0.5 text-xs text-text-secondary';

/** From this many unknown sites on they are one line that opens. */
const UNKNOWN_INLINE = 3;

type Account = BrowserProfile['accounts'][number];

/** The service's name without the account in brackets: "Google (name@example.com)" is "Google". The row keeps the logos and the names; the account is in the panel. */
const serviceOf = (label: string) => label.replace(/\s*\(.+\)$/, '');

/**
 * What a profile is signed in to, as one chip per site: the product's logo (`Logo`, LOR-785; the letter mark where there is no picture, never a bare
 * host) and its name, with a tick where the browser showed the account. With a `limit` it is the row's short form (the first few and "N more", the
 * names without their accounts); without one, the whole list for the panel, where a long run of sites whose account is unknown is one line that opens.
 */
export function SiteChips({ profile, limit }: { profile: BrowserProfile; limit?: number }) {
  const localize = useLocalize();
  const [more, setMore] = useState(false);
  const moreId = `browser-${profile.name}-more`;
  const compact = limit !== undefined;
  const known = profile.accounts.filter((account) => !account.unknown);
  const unknown = profile.accounts.filter((account) => account.unknown);
  const inline = unknown.length <= UNKNOWN_INLINE;

  const accountText = (account: Account): string => {
    if (account.unknown) {
      return localize('com_tenant_settings_browsers_site_unknown', { site: account.label });
    }
    if (compact) return serviceOf(account.label);
    return account.source === 'confirmed'
      ? localize('com_tenant_settings_browsers_confirmed_note', { label: account.label })
      : account.label;
  };
  const chip = (account: Account) => {
    const verified =
      account.source === 'detected' && !account.unknown && /\(.+\)$/.test(account.label);
    return (
      <li
        key={account.label}
        title={account.unknown || compact ? account.label : undefined}
        className={CHIP}
      >
        <Logo
          logo={
            account.host
              ? { kind: 'profile-site', profile: profile.name, host: account.host }
              : null
          }
          name={account.unknown ? (account.host ?? account.label) : serviceOf(account.label)}
          hue={account.host ?? account.label}
          size="xs"
        />
        {account.unknown ? (
          <>
            <span className="min-w-0 truncate">
              {siteHost(account.host ?? account.label) ?? account.label}
            </span>
            <span className="sr-only">
              {localize('com_tenant_settings_browsers_site_unknown', { site: '' })}
            </span>
          </>
        ) : (
          <span className="min-w-0 break-words">{accountText(account)}</span>
        )}
        {/* A tick only where the browser showed the account: a note the person confirmed, and a site with no readable account, are drawn plainly. */}
        {verified ? (
          <Check aria-hidden="true" className="text-status-success h-3.5 w-3.5 shrink-0" />
        ) : null}
      </li>
    );
  };

  if (profile.accounts.length === 0) {
    return (
      <span className="text-text-secondary text-sm">
        {localize('com_tenant_settings_browsers_no_sites')}
      </span>
    );
  }
  const listLabel = localize('com_tenant_settings_browsers_accounts');
  if (compact) {
    const all = [...known, ...unknown];
    const rest = all.length - limit;
    return (
      <ul aria-label={listLabel} className="text-text-primary flex list-none flex-wrap gap-1.5 p-0">
        {all.slice(0, limit).map(chip)}
        {rest > 0 ? (
          <li className={CHIP}>
            {localize('com_tenant_settings_browsers_sites_rest', { count: rest })}
          </li>
        ) : null}
      </ul>
    );
  }
  return (
    <>
      <ul aria-label={listLabel} className="text-text-primary flex list-none flex-wrap gap-1.5 p-0">
        {known.map(chip)}
        {inline ? unknown.map(chip) : null}
      </ul>
      {!inline ? (
        <div className={known.length > 0 ? 'mt-2' : undefined}>
          <Button
            type="button"
            variant="ghost"
            className="-ml-2 min-h-11 gap-1.5 px-2 text-sm"
            aria-expanded={more}
            aria-controls={moreId}
            onClick={() => setMore(!more)}
          >
            {localize('com_tenant_settings_browsers_unknown_more', { count: unknown.length })}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'h-4 w-4 motion-safe:transition-transform motion-safe:duration-150',
                more && 'rotate-180',
              )}
            />
          </Button>
          {more ? (
            <ul
              id={moreId}
              aria-label={localize('com_tenant_settings_browsers_unknown_list')}
              className={cn('flex list-none flex-wrap gap-1.5 p-0', ENTER)}
            >
              {unknown.map(chip)}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
