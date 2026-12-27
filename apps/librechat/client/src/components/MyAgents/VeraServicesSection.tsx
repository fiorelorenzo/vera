/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * What she uses for this person: one row per service she could use for them, with whose account it is, on or off.
 */
import { useId } from 'react';
import { Switch } from '@librechat/client';
import type { VeraChange, VeraService } from '~/data-provider';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';

export default function VeraServicesSection({
  services,
  off,
  onChange,
}: {
  services: VeraService[];
  off: string[];
  onChange: (change: VeraChange) => void;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const rowId = useId();

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId} className="text-base font-semibold">
        {localize('com_vera_uses_title')}
      </h3>
      <p className="text-text-secondary text-sm">
        {localize(services.length > 0 ? 'com_vera_uses_text' : 'com_vera_uses_empty')}
      </p>
      {services.length > 0 ? (
        <ul className="divide-border-medium border-border-medium divide-y border-y">
          {services.map(({ name, title, mine }) => (
            <li key={name}>
              <label className="flex min-h-14 cursor-pointer items-center gap-3 py-2">
                <Logo logo={{ kind: 'connector', name }} name={title} hue={name} />
                <span className="min-w-0 flex-1">
                  <span id={`${rowId}-${name}`} className="block text-sm font-medium break-words">
                    {title}
                  </span>
                  <span id={`${rowId}-${name}-whose`} className="text-text-secondary block text-xs">
                    {localize(mine ? 'com_vera_uses_mine' : 'com_vera_uses_shared')}
                  </span>
                </span>
                <Switch
                  checked={!off.includes(name)}
                  onCheckedChange={(on) => onChange({ part: 'tools', server: name, on })}
                  aria-labelledby={`${rowId}-${name}`}
                  aria-describedby={`${rowId}-${name}-whose`}
                />
              </label>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
