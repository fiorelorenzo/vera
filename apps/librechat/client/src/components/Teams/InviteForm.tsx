import { useEffect, useId, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, Dropdown, Input } from '@librechat/client';
import type { FormEvent } from 'react';
import type { MayInvite, TeamRole } from '~/data-provider/Teams';
import type { InviteBatch } from './useInviteBatch';
import { usePagePhone } from '~/components/PageShell';
import { parseAddresses } from './useInviteBatch';
import useLang from '~/hooks/useLang';
import { formatTime } from '~/utils/format';
import { useLocalize } from '~/hooks';
import { roleName } from './model';

/** What each address of a sending answered, the wait the page is in and why it stopped. */
export function InviteOutcome({ batch, mayInvite }: { batch: InviteBatch; mayInvite: MayInvite }) {
  const localize = useLocalize();
  const lang = useLang();
  const { results, waiting, stopped } = batch;
  const sent =
    mayInvite === 'accounts' ? 'com_teams_invite_sent_if_account' : 'com_teams_invite_sent';

  return (
    <div role="status" aria-live="polite" data-testid="team-invite-outcome">
      {results.length > 0 ? (
        <div className="flex flex-col gap-1 pb-2">
          {results.map((result) => (
            <p key={result.email} className="text-sm [overflow-wrap:anywhere]">
              <span className="text-text-primary font-medium">{result.email}</span>{' '}
              <span
                className={result.state === 'sent' ? 'text-status-success' : 'text-status-error'}
              >
                {localize(result.state === 'sent' ? sent : result.reason)}
              </span>
            </p>
          ))}
        </div>
      ) : null}
      {waiting != null ? (
        <p className="text-status-warning pb-2 text-sm">
          {localize('com_teams_invite_waiting', { count: waiting })}
        </p>
      ) : null}
      {stopped != null ? (
        <p className="text-status-warning pb-2 text-sm">
          {stopped.until
            ? localize('com_teams_invite_stopped', {
                time: formatTime(stopped.until, lang),
              })
            : localize('com_teams_invite_stopped_later')}{' '}
          {stopped.kept ? localize('com_teams_invite_unsent') : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The invite field: one or more addresses and the role they join with. On a phone it opens from a button, so the people are
 * what one sees first.
 */
export default function InviteForm({
  batch,
  mayInvite,
  roles,
}: {
  batch: InviteBatch;
  mayInvite: MayInvite;
  /** The roles the person may give. */
  roles: TeamRole[];
}) {
  const localize = useLocalize();
  const hintId = useId();
  const phone = usePagePhone();
  const [opened, setOpened] = useState(false);
  const addressesRef = useRef<HTMLInputElement>(null);
  /* Opened from the button on a phone, the field takes the focus. */
  useEffect(() => {
    if (opened) {
      addressesRef.current?.focus();
    }
  }, [opened]);
  const fallback = roles.some((role) => role.key === 'member') ? 'member' : (roles[0]?.key ?? '');
  const [picked, setPicked] = useState(fallback);
  const role = roles.some((one) => one.key === picked) ? picked : fallback;
  const { field, setField, busy, send } = batch;
  const addresses = parseAddresses(field);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    /* The button is disabled once the addresses are sent and the field is empty: the focus waits in the field. */
    addressesRef.current?.focus();
    void send(addresses, role ? [role] : ['member'], { fromField: true });
  };

  if (phone && !opened && !busy && field === '') {
    return (
      <Button
        type="button"
        variant="submit"
        className="min-h-11 self-start"
        onClick={() => setOpened(true)}
      >
        <Plus className="size-4" aria-hidden="true" />
        {localize('com_teams_invite')}
      </Button>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 md:flex-row md:items-center">
        <Input
          type="text"
          inputMode="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          ref={addressesRef}
          aria-label={localize('com_teams_invite_addresses')}
          aria-describedby={mayInvite === 'accounts' ? hintId : undefined}
          placeholder={localize('com_teams_invite_placeholder')}
          value={field}
          /* Read only rather than disabled while sending: the field keeps the focus. */
          readOnly={busy}
          onChange={(event) => setField(event.target.value)}
          className="min-w-0 flex-1 max-md:min-h-11"
        />
        <div className="flex gap-2">
          <Dropdown
            value={role}
            onChange={setPicked}
            options={roles.map((one) => ({
              value: one.key,
              label: roleName(one, one.key, localize),
            }))}
            ariaLabel={localize('com_teams_invite_role')}
            disabled={busy}
            variant="field"
            className="min-w-36 flex-1 md:w-auto md:flex-none"
            triggerClassName="max-md:min-h-11"
          />
          <Button
            type="submit"
            variant="submit"
            className="max-md:min-h-11"
            loading={busy}
            disabled={!busy && addresses.length === 0}
            aria-disabled={busy}
          >
            {localize('com_teams_invite')}
          </Button>
        </div>
      </div>
      {mayInvite === 'accounts' ? (
        <p id={hintId} className="text-text-secondary text-xs">
          {localize('com_teams_invite_accounts_hint')}
        </p>
      ) : null}
    </form>
  );
}
