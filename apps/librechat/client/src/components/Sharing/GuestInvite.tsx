import { useEffect, useState } from 'react';
import { Check, Copy, Plus, UserPlus, UserX } from 'lucide-react';
import { Button, Input, Spinner } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';
import { MailNote } from '~/components/TenantSettings/people/MailNote';
import type { MailState } from '~/components/TenantSettings/people/MailNote';
import { guestErrorCode, useEndGuest, useGuests, useInviteGuest } from './useGuests';
import type { Guest, GuestLimits, GuestScope } from './useGuests';

const COPIED_MS = 2000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/** What each refusal of the head says, in the dialog's words. */
const ERROR_KEYS = {
  has_account: 'com_guest_invite_error_has_account',
  company_address: 'com_guest_invite_error_company_address',
  ending: 'com_guest_invite_error_ending',
  limit: 'com_guest_invite_error_limit',
  bad_days: 'com_guest_invite_error_bad_days',
  bad_email: 'com_guest_invite_error_bad_email',
  erasing: 'com_guest_invite_error_erasing',
  forbidden: 'com_guest_invite_error_forbidden',
} as const;

/** What the form says once it is done: an own guest added again, or a new one whose link was mailed or has to be passed on. */
function doneKey(made: { link: string | null; mail?: MailState }) {
  if (made.link == null) return 'com_guest_invite_existing';
  return made.mail?.state === 'sent' ? 'com_guest_invite_mailed' : 'com_guest_invite_done';
}

/**
 * Guests from outside the installation, in a share dialog (`docs/administer/multi-user.md`, "Guests"): the person's own guests to add with one press, and a form to invite a new one by
 * address for a number of days. Offered only to a person whose role holds `sharing.guests` (the head says so in its startup configuration); the head decides at every call.
 * `kind` is what is being shared, so the guest's scope notes it. A new guest comes with a single-use link that sets its password, shown once with a Copy button.
 */
type Props = {
  kind: GuestScope;
  /** The ids already named in the dialog, which the list does not offer again. */
  chosenIds: string[];
  disabled: boolean;
  /** Names a guest in the dialog: a chat's list is saved with the dialog's Share, an artifact's at once. */
  onPick: (guest: Guest) => void;
};

export default function GuestInvite(props: Props) {
  const { data: startupConfig } = useGetStartupConfig();
  const limits = startupConfig?.guestInvites;
  return limits == null ? null : <GuestInviteForm {...props} limits={limits} />;
}

function GuestInviteForm({
  kind,
  chosenIds,
  disabled,
  onPick,
  limits,
}: Props & { limits: GuestLimits }) {
  const localize = useLocalize();
  const lang = useLang();
  const guests = useGuests(true);
  const invite = useInviteGuest();
  const end = useEndGuest();
  /** The guest whose End was pressed once: the second press ends it. */
  const [ending, setEnding] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [days, setDays] = useState<string>(String(limits.days));
  const [made, setMade] = useState<{
    email: string;
    link: string | null;
    mail?: MailState;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [code, setCode] = useState<string | null>(null);

  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const count = Number(days);
  const validDays = Number.isInteger(count) && count >= 1 && count <= limits.maxDays;
  const validEmail = EMAIL.test(email.trim());
  const own = (guests.data?.guests ?? []).filter((guest) => !chosenIds.includes(guest.id));
  const busy = invite.isLoading || disabled;

  const submit = () => {
    setCode(null);
    setMade(null);
    invite.mutate(
      { email: email.trim(), days: count, scope: [kind] },
      {
        onSuccess: (result) => {
          setMade({ email: result.guest.email, link: result.link, mail: result.mail });
          setEmail('');
          onPick(result.guest);
        },
        onError: (error) => setCode(guestErrorCode(error)),
      },
    );
  };
  const copy = () => {
    if (made?.link == null) {
      return;
    }
    navigator.clipboard
      .writeText(made.link)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };
  const errorKey = code == null ? null : (ERROR_KEYS[code as keyof typeof ERROR_KEYS] ?? null);

  return (
    <section
      data-testid="guest-invite"
      aria-labelledby="guest-invite-title"
      className="border-border-light flex flex-col gap-2 rounded-lg border p-3"
    >
      <h3
        id="guest-invite-title"
        className="text-text-primary flex items-center gap-1.5 text-sm font-semibold"
      >
        <UserPlus className="size-4" aria-hidden="true" />
        {localize('com_guest_invite_title')}
      </h3>
      <p className="text-text-secondary text-xs">
        {localize(
          kind === 'chats' ? 'com_guest_invite_help_chat' : 'com_guest_invite_help_artifact',
        )}
      </p>

      {own.length > 0 ? (
        <div>
          <h4 className="text-text-primary text-xs font-semibold">
            {localize('com_guest_invite_yours')}
          </h4>
          <ul data-testid="guest-invite-own" className="flex flex-col">
            {own.map((guest) => (
              <li
                key={guest.id}
                className="border-border-light flex min-h-11 items-center gap-3 border-b last:border-b-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="text-text-primary block truncate text-sm font-medium">
                    {guest.email}
                  </span>
                  <span className="text-text-secondary block truncate text-xs">
                    {localize('com_guest_invite_until', { date: formatDay(guest.expiresAt, lang) })}
                  </span>
                </span>
                <Button
                  type="button"
                  variant={ending === guest.id ? 'destructive-soft' : 'outline'}
                  size={ending === guest.id ? 'default' : 'icon'}
                  aria-label={localize(
                    ending === guest.id ? 'com_guest_invite_end_confirm' : 'com_guest_invite_end',
                    { name: guest.email },
                  )}
                  title={localize('com_guest_invite_end', { name: guest.email })}
                  disabled={end.isLoading || disabled}
                  onClick={() => {
                    if (ending !== guest.id) {
                      setEnding(guest.id);
                      return;
                    }
                    setEnding(null);
                    end.mutate(guest.id);
                  }}
                  data-testid={`guest-invite-end-${guest.id}`}
                  className="min-h-9 shrink-0"
                >
                  <UserX className="size-4" aria-hidden="true" />
                  {ending === guest.id ? (
                    <span>{localize('com_guest_invite_end_confirm_label')}</span>
                  ) : null}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={localize('com_guest_invite_add', { name: guest.email })}
                  title={localize('com_guest_invite_add', { name: guest.email })}
                  disabled={busy}
                  onClick={() => onPick(guest)}
                  data-testid={`guest-invite-add-${guest.id}`}
                  className="size-9 shrink-0"
                >
                  <Plus className="size-4" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (validEmail && validDays && !busy) {
            submit();
          }
        }}
      >
        <div className="flex flex-col gap-2 sm:flex-row">
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="text-text-secondary text-xs">
              {localize('com_guest_invite_email')}
            </span>
            <Input
              type="email"
              inputMode="email"
              autoComplete="off"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              data-testid="guest-invite-email"
              className="h-11"
            />
          </label>
          <label className="flex w-full flex-col gap-1 sm:w-32">
            <span className="text-text-secondary text-xs">
              {localize('com_guest_invite_days', { max: limits.maxDays })}
            </span>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={limits.maxDays}
              value={days}
              onChange={(event) => setDays(event.target.value)}
              data-testid="guest-invite-days"
              aria-invalid={!validDays}
              className="h-11"
            />
          </label>
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="submit"
            variant="outline"
            className="min-h-11"
            disabled={busy || !validEmail || !validDays}
            data-testid="guest-invite-submit"
          >
            {invite.isLoading ? <Spinner className="size-4" /> : null}
            {localize('com_guest_invite_submit')}
          </Button>
        </div>
      </form>

      {errorKey != null || code != null ? (
        <p role="alert" data-testid="guest-invite-error" className="text-status-error text-sm">
          {localize(errorKey ?? 'com_guest_invite_error_failed', {
            limit: limits.perPerson,
            max: limits.maxDays,
          })}
        </p>
      ) : null}

      {made != null ? (
        <div
          role="status"
          data-testid="guest-invite-done"
          className="border-border-light bg-surface-secondary flex flex-col gap-2 rounded-lg border p-3"
        >
          <p className="text-text-primary text-sm">
            {localize(doneKey(made), { email: made.email })}
          </p>
          {made.mail?.state === 'sent' ? null : <MailNote mail={made.mail} />}
          {made.link != null ? (
            <>
              <p
                data-testid="guest-invite-link"
                className="text-text-secondary font-mono text-xs break-all"
              >
                {made.link}
              </p>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={copy}
                  data-testid="guest-invite-copy"
                >
                  {copied ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    <Copy className="size-4" aria-hidden="true" />
                  )}
                  <span>
                    {localize(copied ? 'com_guest_invite_copied' : 'com_guest_invite_copy')}
                  </span>
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
