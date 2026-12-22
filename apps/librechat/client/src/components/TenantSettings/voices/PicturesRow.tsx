import { useId } from 'react';
import { Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CredentialRow } from '../CredentialRow';
import type { AreaProps } from '../areas/types';
import type { PictureRoute } from '../types';
import { currentValue } from '../ops';

/** What usage and the spending alert count a picture at, and which of those numbers are assumed. */
function Prices({ routes, lang }: { routes: PictureRoute[]; lang: string }) {
  const localize = useLocalize();
  const money = new Intl.NumberFormat(lang, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 3,
  });
  const line = ({ kind, label, model, price }: PictureRoute) => {
    const values = { label, model, price: money.format(price.usd.medium) };
    if (kind === 'subscription') {
      return localize('com_tenant_settings_voices_pictures_price_plan', values);
    }
    return price.listed
      ? localize('com_tenant_settings_voices_pictures_price', values)
      : localize('com_tenant_settings_voices_pictures_price_assumed', values);
  };
  const day = new Date(`${routes[0].pricedOn}T00:00:00Z`).toLocaleDateString(lang, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return (
    <ul className="text-text-secondary mt-1 text-xs" data-testid="voice-picture-prices">
      {routes.map((route) => (
        <li key={route.providerId}>{line(route)}</li>
      ))}
      <li>{localize('com_tenant_settings_voices_pictures_priced_on', { date: day })}</li>
    </ul>
  );
}

/**
 * TENANT-ONLY. The one row of a voice that makes pictures: off unless turned on, saying who receives the description, with the key
 * of a route that has none. A person who may not change settings is shown nothing of it.
 */
export function PicturesRow({ index, p }: { index: number; p: AreaProps }) {
  const localize = useLocalize();
  const id = useId();
  if (!p.canWrite) {
    return null;
  }
  const path = ['voices', index, 'pictures'];
  const on = currentValue(p.state.config, p.staged, path) === true;
  const routes = p.state.pictureRoutes ?? [];
  const dirty = JSON.stringify(path) in p.staged.edits;
  const missing = on
    ? p.state.credentials.filter(
        (row) => !row.set && routes.some((route) => route.credential === row.ref),
      )
    : [];

  return (
    <div className="border-border-light border-t py-3" data-testid="voice-pictures">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span id={`${id}-label`} className="text-text-primary text-sm font-medium">
            {localize('com_tenant_settings_voices_pictures')}
            {dirty ? <span className="text-text-secondary ml-2 text-xs">*</span> : null}
          </span>
          <p id={`${id}-note`} className="text-text-secondary mt-0.5 text-xs">
            {routes.length === 0
              ? localize('com_tenant_settings_voices_pictures_none')
              : localize('com_tenant_settings_voices_pictures_note', {
                  providers: routes.map((route) => route.label).join(', '),
                })}
          </p>
          {routes.length > 0 ? <Prices routes={routes} lang={p.lang} /> : null}
        </div>
        <Switch
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-note`}
          disabled={!on && routes.length === 0}
          checked={on}
          onCheckedChange={(next) => p.onChange(path, next)}
        />
      </div>
      {missing.length > 0 ? (
        <ul>
          {missing.map((row) => (
            <CredentialRow
              key={row.ref}
              row={row}
              canWrite={p.canWrite}
              title={localize('com_tenant_settings_cred_title_of', {
                name: routes.find((route) => route.credential === row.ref)?.label ?? row.ref,
              })}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
