import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Input } from '@librechat/client';
import { Callout, StepDialog } from '../ui';
import { guestFailure, guestProblemKey, useEndAdminGuest, useExtendGuest } from './guests';
import type { AdminGuest } from './guests';
import { useLocalize } from '~/hooks';
import { formatDay } from '~/utils/format';

type Props = { open: boolean; onClose: () => void; guest: AdminGuest };

/**
 * Giving a guest more days: one number, with the most it may be given said beside it. Done at once when the button is pressed (it does not wait for Save): the new
 * date is on the guest's account as soon as the head answers. The parent mounts it with a new `key` per opening.
 */
export function ExtendGuestDialog({
  open,
  onClose,
  guest,
  maxDays,
  language,
}: Props & { maxDays: number; language: string }) {
  const t = useLocalize();
  const extend = useExtendGuest();
  const room = guest.extendableDays;
  const [days, setDays] = useState(String(Math.min(7, Math.max(room, 1))));
  const wanted = Number(days);
  const valid = Number.isInteger(wanted) && wanted >= 1 && wanted <= room;
  const failure = extend.error ? guestFailure(extend.error) : null;
  const done = extend.data?.guest;
  let body: ReactNode;
  if (done) {
    body = (
      <Callout tone="ok" role="status">
        {t('com_tenant_settings_guests_extend_done', {
          email: guest.email,
          date: formatDay(done.expiresAt, language),
        })}
      </Callout>
    );
  } else if (room < 1) {
    body = (
      <Callout tone="warn">{t('com_tenant_settings_guests_extend_none', { max: maxDays })}</Callout>
    );
  } else {
    body = (
      <>
        <label htmlFor="guest-extend-days" className="text-sm font-medium">
          {t('com_tenant_settings_guests_extend_label')}
        </label>
        <Input
          id="guest-extend-days"
          type="number"
          inputMode="numeric"
          min={1}
          max={room}
          value={days}
          className="w-32"
          aria-describedby="guest-extend-help"
          onChange={(e) => setDays(e.target.value)}
        />
        <p id="guest-extend-help" className="text-text-secondary text-sm">
          {t('com_tenant_settings_guests_extend_help', {
            room,
            max: maxDays,
            date: formatDay(guest.expiresAt, language),
          })}
        </p>
        <p className="text-text-secondary text-sm">{t('com_tenant_settings_guests_now')}</p>
      </>
    );
  }
  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : onClose())}
      title={t('com_tenant_settings_guests_extend_title')}
      stepTitle={guest.email}
      step={0}
      steps={1}
      footer={
        done ? (
          <Button type="button" variant="approve" className="min-h-11" onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
              {t('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="submit"
              className="min-h-11"
              disabled={!valid}
              loading={extend.isLoading}
              onClick={() => extend.mutate({ id: guest.id, days: wanted })}
            >
              {t('com_tenant_settings_guests_extend_confirm')}
            </Button>
          </>
        )
      }
    >
      {body}
      {failure ? (
        <Callout tone="warn" role="alert">
          {t(guestProblemKey(failure.code), {
            max: failure.maxDays ?? maxDays,
            remaining: failure.remaining ?? 0,
          })}
        </Callout>
      ) : null}
    </StepDialog>
  );
}

/**
 * Ending a guest now: one question that says what happens. Not a staged change, and not undone: inviting the address again makes a new guest. The parent mounts it with a
 * new `key` per opening, so a second opening never shows the first answer.
 */
export function EndGuestDialog({ open, onClose, guest }: Props) {
  const t = useLocalize();
  const end = useEndAdminGuest();
  const failure = end.error ? guestFailure(end.error) : null;
  const done = end.data !== undefined;
  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : onClose())}
      title={t('com_tenant_settings_guests_end_title')}
      stepTitle={guest.email}
      step={0}
      steps={1}
      footer={
        done ? (
          <Button type="button" variant="approve" className="min-h-11" onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
              {t('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={end.isLoading}
              onClick={() => end.mutate(guest.id)}
            >
              {t('com_tenant_settings_guests_end_confirm')}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <Callout tone="ok" role="status">
          {t('com_tenant_settings_guests_end_done', { email: guest.email })}
        </Callout>
      ) : (
        <>
          <p className="text-sm">
            {t('com_tenant_settings_guests_end_body', { email: guest.email })}
          </p>
          <p className="text-text-secondary text-sm">{t('com_tenant_settings_guests_now')}</p>
        </>
      )}
      {failure ? (
        <Callout tone="warn" role="alert">
          {t(guestProblemKey(failure.code), { max: 0, remaining: 0 })}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
