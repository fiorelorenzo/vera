import { useState } from 'react';
import { Button } from '@librechat/client';
import { CircleCheck, CircleX, Clock } from 'lucide-react';
import { Callout } from '../ui';
import { ExtendGuestDialog, EndGuestDialog } from './GuestDialogs';
import { useAdminGuests } from './guests';
import { MailNote } from './MailNote';
import type { AdminGuest } from './guests';
import { useLocalize } from '~/hooks';
import { formatDay } from '~/utils/format';

/** Which dialog is open and for whom; `n` counts openings so each mounts fresh with nothing typed. */
type Target = { n: number; kind: 'extend' | 'end' | null; guest: AdminGuest | null };
const NONE: Target = { n: 0, kind: null, guest: null };

const STATUS = {
  active: {
    icon: CircleCheck,
    tone: 'text-status-success',
    key: 'com_tenant_settings_guests_status_active',
  },
  expired: {
    icon: Clock,
    tone: 'text-status-warning',
    key: 'com_tenant_settings_guests_status_expired',
  },
  ended: {
    icon: CircleX,
    tone: 'text-text-secondary',
    key: 'com_tenant_settings_guests_status_ended',
  },
} as const;

/**
 * The guests from outside the installation, for whoever holds `users.manage` (`docs/administer/multi-user.md`, "Guests"): who invited each, what was shared, when it ends, and
 * the two things an administrator may do, give an active one more days (never past the longest a guest lasts) and end it now. A status is a colour, an icon and a word.
 */
export function GuestsPanel({ language }: { language: string }) {
  const t = useLocalize();
  const query = useAdminGuests(true);
  const [target, setTarget] = useState<Target>(NONE);
  const open = (kind: 'extend' | 'end', guest: AdminGuest) =>
    setTarget((d) => ({ n: d.n + 1, kind, guest }));
  const guests = query.data?.guests ?? [];

  if (query.isError) {
    return <Callout tone="warn">{t('com_tenant_settings_guests_error_load')}</Callout>;
  }
  if (query.data == null) {
    return (
      <p className="text-text-secondary text-sm" role="status">
        {t('com_tenant_settings_guests_loading')}
      </p>
    );
  }
  return (
    <>
      {guests.length === 0 ? (
        <p data-testid="guests-empty" className="text-text-secondary text-sm">
          {t('com_tenant_settings_guests_empty')}
        </p>
      ) : (
        <ul
          data-testid="guests-list"
          className="divide-border-light border-border-light divide-y rounded-lg border px-4"
        >
          {guests.map((guest) => {
            const status = STATUS[guest.status];
            const Icon = status.icon;
            const day = formatDay(guest.endedAt ?? guest.expiresAt, language);
            return (
              <li
                key={guest.id}
                data-testid={`guest-row-${guest.id}`}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3"
              >
                <div className="min-w-0 flex-1 basis-64">
                  <p className="text-sm font-medium break-all">{guest.email}</p>
                  <p className="text-text-secondary text-xs">
                    {guest.inviterEmail == null
                      ? t('com_tenant_settings_guests_inviter_unknown')
                      : t('com_tenant_settings_guests_inviter', { email: guest.inviterEmail })}
                    {' · '}
                    {guest.scope
                      .map((kind) => t(`com_tenant_settings_guests_scope_${kind}` as never))
                      .join(', ')}
                  </p>
                  <p className="text-text-secondary text-xs">
                    {t(`com_tenant_settings_guests_when_${guest.status}` as never, { date: day })}
                  </p>
                  <MailNote mail={guest.status === 'active' ? guest.mail : undefined} />
                </div>
                <span
                  data-testid={`guest-status-${guest.id}`}
                  className={`flex items-center gap-1.5 text-sm ${status.tone}`}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  {t(status.key)}
                </span>
                {guest.status === 'active' ? (
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      data-testid={`guest-extend-${guest.id}`}
                      onClick={() => open('extend', guest)}
                    >
                      {t('com_tenant_settings_guests_extend')}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      className="min-h-11"
                      data-testid={`guest-end-${guest.id}`}
                      onClick={() => open('end', guest)}
                    >
                      {t('com_tenant_settings_guests_end')}
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {target.guest != null && target.kind === 'extend' ? (
        <ExtendGuestDialog
          key={`extend-${target.n}`}
          open
          onClose={() => setTarget((d) => ({ ...d, kind: null }))}
          guest={target.guest}
          maxDays={query.data.limits.maxDays}
          language={language}
        />
      ) : null}
      {target.guest != null && target.kind === 'end' ? (
        <EndGuestDialog
          key={`end-${target.n}`}
          open
          onClose={() => setTarget((d) => ({ ...d, kind: null }))}
          guest={target.guest}
        />
      ) : null}
    </>
  );
}
