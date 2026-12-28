/**
 * TENANT-ONLY. A team's people: one table of who is in it and who was invited, their roles added and removed in place, and at
 * a phone's width one row each that opens what can be done. What the person may not do is not offered.
 */
import { useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { ChevronRight, Plus, X } from 'lucide-react';
import {
  Chip,
  Button,
  Checkbox,
  OGDialog,
  IconButton,
  DropdownPopup,
  buttonVariants,
  useToastContext,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import type { TeamDetail, TeamInvite, TeamPerson, TeamRole } from '~/data-provider/Teams';
import type { InviteBatch } from './useInviteBatch';
import { teamsApi, useForgetTeam, useRefreshTeams, useTeamWrite } from '~/data-provider/Teams';
import { covers, isOwner, permissionsOf, roleName, teamErrorKey } from './model';
import type { Localize } from './model';
import InviteForm, { InviteOutcome } from './InviteForm';
import { usePagePhone } from '~/components/PageShell';
import { GRID, GRID_CELL, GRID_HEAD, GRID_HEAD_ROW, GRID_ROW, GRID_WRAP } from './grid';
import ConfirmDialog from './ConfirmDialog';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';
import { useLocalize } from '~/hooks';
import TeamMark from './TeamMark';
import Waiting from './Waiting';
import { cn } from '~/utils';

/** What the signed-in person may do to each row. */
function rights({ team, roles, people, mayInvite }: TeamDetail) {
  const mine = team.can;
  const home = team.kind === 'home';
  const lastOwner = (person: TeamPerson) => isOwner(person) && people.filter(isOwner).length === 1;
  /** Nobody touches a person who holds a permission they lack. */
  const reaches = (person: Pick<TeamPerson, 'roles'>) =>
    !home && covers(mine, permissionsOf(person, roles));
  const editsRoles = (person: TeamPerson) => mine.includes('roles') && reaches(person);
  return {
    home,
    lastOwner,
    editsRoles,
    /** The roles that can still be given to a person. */
    addable: (person: TeamPerson): TeamRole[] =>
      editsRoles(person)
        ? roles.filter((role) => !person.roles.includes(role.key) && covers(mine, role.can))
        : [],
    /** A role can be taken off while one is left, and the last owner stays one. */
    removable: (person: TeamPerson, role: TeamRole): boolean =>
      editsRoles(person) &&
      covers(mine, role.can) &&
      person.roles.length > 1 &&
      !(role.key === 'owner' && lastOwner(person)),
    leaves: (person: TeamPerson) => person.you && !home && !lastOwner(person),
    removes: (person: TeamPerson) => !person.you && mine.includes('members') && reaches(person),
    cancels: mine.includes('members'),
    resends: (invite: TeamInvite) => mayInvite !== 'nobody' && reaches(invite),
  };
}
type Rights = ReturnType<typeof rights>;

function RoleAdd({
  name,
  roles,
  disabled,
  onAdd,
}: {
  name: string;
  roles: TeamRole[];
  disabled: boolean;
  onAdd: (key: string) => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={
        <Ariakit.MenuButton
          disabled={disabled}
          /* It keeps the focus while a change is on its way. */
          accessibleWhenDisabled
          aria-label={localize('com_teams_role_add', { name })}
          className={cn(buttonVariants({ variant: 'ghost', size: 'icon-sm' }))}
        >
          <Plus className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={roles.map((role) => ({
        id: `${menuId}-${role.key}`,
        label: roleName(role, role.key, localize),
        onClick: () => onAdd(role.key),
      }))}
    />
  );
}

type RowsProps = {
  detail: TeamDetail;
  may: Rights;
  busy: boolean;
  batchBusy: boolean;
  onRoles: (person: TeamPerson, roles: string[]) => void;
  onAsk: (person: TeamPerson) => void;
  onResend: (invite: TeamInvite) => void;
  onCancel: (invite: TeamInvite) => void;
  /** Focuses a person's row by their id, or the list's title with `list`. */
  focusOn: (at: string) => void;
};

const personName = (person: TeamPerson, localize: Localize): string =>
  person.you ? localize('com_teams_you') : person.name;

function PeopleTable({
  detail,
  may,
  busy,
  batchBusy,
  onRoles,
  onAsk,
  onResend,
  onCancel,
}: RowsProps) {
  const localize = useLocalize();
  const lang = useLang();
  const { team, roles, people, invitations } = detail;
  const named = (key: string) =>
    roleName(
      roles.find((role) => role.key === key),
      key,
      localize,
    );

  return (
    <div className={GRID_WRAP}>
      <table className={GRID} data-testid="team-people">
        <thead>
          <tr className={GRID_HEAD_ROW}>
            <th scope="col" className={GRID_HEAD}>
              {localize('com_teams_column_person')}
            </th>
            {may.home ? null : (
              <>
                <th scope="col" className={GRID_HEAD}>
                  {localize('com_teams_column_roles', { team: team.name })}
                </th>
                <th scope="col" className={GRID_HEAD}>
                  {localize('com_teams_column_actions')}
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {people.map((person) => {
            const name = personName(person, localize);
            const addable = may.addable(person);
            return (
              <tr
                key={person.userId}
                className={GRID_ROW}
                data-testid={`team-person-${person.userId}`}
              >
                <td className={GRID_CELL}>
                  <div className="flex items-center gap-3">
                    <TeamMark name={person.name} round />
                    <div className="min-w-0">
                      <p
                        tabIndex={-1}
                        data-focus={person.userId}
                        className="text-text-primary font-medium [overflow-wrap:anywhere]"
                      >
                        {name}
                      </p>
                      <p className="text-text-secondary text-xs [overflow-wrap:anywhere]">
                        {person.email}
                      </p>
                    </div>
                  </div>
                </td>
                {may.home ? null : (
                  <>
                    <td className={GRID_CELL}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {person.roles.map((key) => {
                          const role = roles.find((one) => one.key === key);
                          const removable = role != null && may.removable(person, role);
                          return (
                            <Chip
                              key={key}
                              tone="surface"
                              trailing={
                                removable ? (
                                  <Waiting on={busy}>
                                    <IconButton
                                      label={localize('com_teams_role_take', {
                                        role: named(key),
                                        name,
                                      })}
                                      size="xs"
                                      aria-disabled={busy}
                                      onClick={() =>
                                        onRoles(
                                          person,
                                          person.roles.filter((held) => held !== key),
                                        )
                                      }
                                    >
                                      <X className="size-3" aria-hidden="true" />
                                    </IconButton>
                                  </Waiting>
                                ) : undefined
                              }
                            >
                              {named(key)}
                            </Chip>
                          );
                        })}
                        {addable.length > 0 ? (
                          <Waiting on={busy}>
                            <RoleAdd
                              name={name}
                              roles={addable}
                              disabled={busy}
                              onAdd={(key) => onRoles(person, [...person.roles, key])}
                            />
                          </Waiting>
                        ) : null}
                      </div>
                    </td>
                    <td className={GRID_CELL}>
                      {person.you && may.lastOwner(person) ? (
                        <span className="text-text-secondary text-xs">
                          {localize('com_teams_last_owner')}
                        </span>
                      ) : null}
                      {may.leaves(person) ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => onAsk(person)}
                        >
                          {localize('com_teams_leave')}
                        </Button>
                      ) : null}
                      {may.removes(person) ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={localize('com_teams_remove_named', { name })}
                          onClick={() => onAsk(person)}
                        >
                          {localize('com_teams_remove')}
                        </Button>
                      ) : null}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
          {invitations.map((invite) => (
            <tr key={invite.id} className={GRID_ROW} data-testid={`team-invite-${invite.id}`}>
              <td className={GRID_CELL}>
                <div className="flex items-center gap-3">
                  <TeamMark name={invite.email} round />
                  <div className="min-w-0">
                    <p className="text-text-primary font-medium [overflow-wrap:anywhere]">
                      {invite.email}
                    </p>
                    <p className="text-text-secondary text-xs">
                      {invite.invitedBy
                        ? localize('com_teams_invited_by', { name: invite.invitedBy.name })
                        : localize('com_teams_invited')}
                    </p>
                  </div>
                </div>
              </td>
              <td className={GRID_CELL}>
                <div className="flex flex-wrap items-center gap-1.5">
                  {invite.roles.map((key) => (
                    <Chip key={key} tone="surface">
                      {named(key)}
                    </Chip>
                  ))}
                  <Chip tone="warning">
                    {localize('com_teams_invite_ends', { date: formatDay(invite.endsAt, lang) })}
                  </Chip>
                </div>
              </td>
              <td className={GRID_CELL}>
                <div className="flex flex-wrap gap-1">
                  {may.resends(invite) ? (
                    <Waiting on={batchBusy}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-disabled={batchBusy}
                        aria-label={localize('com_teams_resend_named', { email: invite.email })}
                        onClick={() => onResend(invite)}
                      >
                        {localize('com_teams_resend')}
                      </Button>
                    </Waiting>
                  ) : null}
                  {may.cancels ? (
                    <Waiting on={busy}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-disabled={busy}
                        aria-label={localize('com_teams_cancel_invite_named', {
                          email: invite.email,
                        })}
                        onClick={() => onCancel(invite)}
                      >
                        {localize('com_teams_cancel_invite')}
                      </Button>
                    </Waiting>
                  ) : null}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type Picked = { kind: 'person'; id: string } | { kind: 'invite'; id: string };

/** One row of the phone's list: it opens where there is something to do, and only then carries an arrow. */
function Row({
  name,
  initialOf = name,
  detail,
  testId,
  onOpen,
}: {
  name: string;
  /** Whose initial the mark shows, where the row says "You" in place of a name. */
  initialOf?: string;
  detail: string;
  testId: string;
  onOpen?: () => void;
}) {
  const content = (
    <>
      <TeamMark name={initialOf} round />
      <span className="min-w-0 flex-1 text-left">
        <span className="text-text-primary block text-sm font-medium [overflow-wrap:anywhere]">
          {name}
        </span>
        <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">{detail}</span>
      </span>
    </>
  );
  const className = 'border-border-light flex min-h-14 w-full items-center gap-3 border-b py-2';
  if (!onOpen) {
    return (
      <div className={className} data-testid={testId}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={testId}
      className={cn(
        className,
        'hover:bg-surface-hover focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2',
      )}
    >
      {content}
      <ChevronRight className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
    </button>
  );
}

function PeopleList(props: RowsProps) {
  const { detail, may, busy, batchBusy, onRoles, onAsk, onResend, onCancel, focusOn } = props;
  const localize = useLocalize();
  const lang = useLang();
  const [picked, setPicked] = useState<Picked | null>(null);
  /** The row of a cancelled invitation is about to go, so the dialog does not give it the focus back. */
  const cancelled = useRef(false);
  const { roles, people, invitations } = detail;
  const named = (key: string) =>
    roleName(
      roles.find((role) => role.key === key),
      key,
      localize,
    );
  const ends = (invite: TeamInvite) =>
    localize('com_teams_invite_ends', { date: formatDay(invite.endsAt, lang) });

  const person = picked?.kind === 'person' ? people.find((one) => one.userId === picked.id) : null;
  const invite = picked?.kind === 'invite' ? invitations.find((one) => one.id === picked.id) : null;
  const action = 'min-h-11 w-full';

  return (
    <div data-testid="team-people">
      {people.map((one) => {
        const opens = may.editsRoles(one) || may.removes(one) || may.leaves(one) || undefined;
        const held = may.home ? one.email : one.roles.map(named).join(', ');
        return (
          <Row
            key={one.userId}
            testId={`team-person-${one.userId}`}
            name={personName(one, localize)}
            initialOf={one.name}
            detail={
              one.you && !may.home && may.lastOwner(one)
                ? `${held} · ${localize('com_teams_last_owner')}`
                : held
            }
            onOpen={opens && (() => setPicked({ kind: 'person', id: one.userId }))}
          />
        );
      })}
      {invitations.map((one) => (
        <Row
          key={one.id}
          testId={`team-invite-${one.id}`}
          name={one.email}
          detail={`${localize('com_teams_invited')}, ${ends(one)}`}
          onOpen={
            may.cancels || may.resends(one)
              ? () => setPicked({ kind: 'invite', id: one.id })
              : undefined
          }
        />
      ))}

      <OGDialog
        open={person != null || invite != null}
        onOpenChange={(next) => (next ? undefined : setPicked(null))}
      >
        <OGDialogContent
          aria-describedby={undefined}
          data-testid="team-row-dialog"
          className="flex max-h-[85dvh] w-11/12 max-w-md flex-col gap-3 overflow-y-auto"
          onCloseAutoFocus={(event) => {
            if (cancelled.current) {
              cancelled.current = false;
              event.preventDefault();
              focusOn('list');
            }
          }}
        >
          <OGDialogHeader>
            <OGDialogTitle className="[overflow-wrap:anywhere]">
              {person ? personName(person, localize) : (invite?.email ?? '')}
            </OGDialogTitle>
          </OGDialogHeader>
          {person ? (
            <>
              <p className="text-text-secondary text-sm [overflow-wrap:anywhere]">{person.email}</p>
              {may.editsRoles(person) ? (
                <fieldset className="flex flex-col">
                  <legend className="text-text-primary text-sm font-semibold">
                    {localize('com_teams_roles')}
                  </legend>
                  {roles.map((role) => {
                    const held = person.roles.includes(role.key);
                    const enabled = held
                      ? may.removable(person, role)
                      : may.addable(person).includes(role);
                    return (
                      <label
                        key={role.key}
                        className="border-border-light flex min-h-11 items-center gap-3 border-b text-sm"
                      >
                        <Waiting on={enabled && busy}>
                          <Checkbox
                            checked={held}
                            /* Disabled where it can never be pressed; only marked so while a change is on its way. */
                            disabled={!enabled}
                            aria-disabled={enabled && busy}
                            aria-label={roleName(role, role.key, localize)}
                            onCheckedChange={() =>
                              onRoles(
                                person,
                                held
                                  ? person.roles.filter((key) => key !== role.key)
                                  : [...person.roles, role.key],
                              )
                            }
                          />
                        </Waiting>
                        <span>{roleName(role, role.key, localize)}</span>
                      </label>
                    );
                  })}
                </fieldset>
              ) : (
                <p className="text-sm">{person.roles.map(named).join(', ')}</p>
              )}
              {may.removes(person) || may.leaves(person) ? (
                <Button
                  type="button"
                  variant="reject"
                  className={action}
                  onClick={() => {
                    setPicked(null);
                    onAsk(person);
                  }}
                >
                  {localize(person.you ? 'com_teams_leave' : 'com_teams_remove')}
                </Button>
              ) : null}
            </>
          ) : null}
          {invite ? (
            <>
              <p className="text-text-secondary text-sm">
                {invite.roles.map(named).join(', ')} · {ends(invite)}
              </p>
              {may.resends(invite) ? (
                <Button
                  type="button"
                  variant="outline"
                  className={action}
                  disabled={batchBusy}
                  onClick={() => {
                    setPicked(null);
                    onResend(invite);
                  }}
                >
                  {localize('com_teams_resend')}
                </Button>
              ) : null}
              {may.cancels ? (
                <Button
                  type="button"
                  variant="reject"
                  className={action}
                  disabled={busy}
                  onClick={() => {
                    cancelled.current = true;
                    setPicked(null);
                    onCancel(invite);
                  }}
                >
                  {localize('com_teams_cancel_invite')}
                </Button>
              ) : null}
            </>
          ) : null}
        </OGDialogContent>
      </OGDialog>
    </div>
  );
}

export default function People({ detail, batch }: { detail: TeamDetail; batch: InviteBatch }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const phone = usePagePhone();
  const forget = useForgetTeam();
  const { showToast } = useToastContext();
  const [asked, setAsked] = useState<TeamPerson | null>(null);
  const { team, roles, mayInvite } = detail;
  const may = rights(detail);
  const root = useRef<HTMLDivElement>(null);
  const focusOn = (at: string) =>
    root.current?.querySelector<HTMLElement>(`[data-focus="${at}"]`)?.focus();
  const removed = useRef(false);

  const setRoles = useTeamWrite(({ userId, keys }: { userId: string; keys: string[] }) =>
    teamsApi.setRoles(team.id, userId, keys),
  );
  const cancel = useTeamWrite((id: string) => teamsApi.cancelInvite(team.id, id));
  const remove = useTeamWrite((userId: string) => teamsApi.removePerson(team.id, userId));
  const refresh = useRefreshTeams();
  const leave = useMutation((userId: string) => teamsApi.removePerson(team.id, userId), {
    /* Refused: what the person may do here has changed, so it is read again. */
    onError: () => void refresh(),
    onSuccess: () => {
      forget(team.id);
      showToast({ message: localize('com_teams_left', { team: team.name }), status: 'success' });
      navigate('/c/new', { replace: true });
    },
  });

  const asking = asked?.you ? leave : remove;
  const failed = setRoles.error ?? cancel.error;
  const busy = setRoles.isLoading || cancel.isLoading;
  const rows: RowsProps = {
    detail,
    may,
    busy,
    batchBusy: batch.busy,
    focusOn,
    /* The controls stay while a change is on its way, so a second press is let go here. */
    onRoles: (person, keys) => {
      if (busy) {
        return;
      }
      /* The pressed control goes where a role is taken off, or the last one to give is given: the row takes the focus now. */
      if (keys.length < person.roles.length || may.addable(person).length === 1) {
        focusOn(person.userId);
      }
      cancel.reset();
      setRoles.mutate({ userId: person.userId, keys });
    },
    onAsk: (person) => {
      remove.reset();
      leave.reset();
      setAsked(person);
    },
    onResend: (invite) => void batch.send([invite.email], invite.roles, { fromField: false }),
    onCancel: (invite) => {
      if (busy) {
        return;
      }
      focusOn('list');
      setRoles.reset();
      cancel.mutate(invite.id);
    },
  };

  return (
    <div ref={root} className="flex flex-col gap-3">
      <h2 tabIndex={-1} data-focus="list" className="sr-only">
        {localize('com_teams_tab_people')}
      </h2>
      {mayInvite !== 'nobody' ? (
        <InviteForm
          batch={batch}
          mayInvite={mayInvite}
          roles={roles.filter((role) => covers(team.can, role.can))}
        />
      ) : null}
      <InviteOutcome batch={batch} mayInvite={mayInvite} />
      {failed != null ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(teamErrorKey(failed))}
        </p>
      ) : null}
      {phone ? <PeopleList {...rows} /> : <PeopleTable {...rows} />}
      <ConfirmDialog
        open={asked != null}
        onClose={() => setAsked(null)}
        destructive
        testId="team-person-confirm"
        title={
          asked?.you
            ? localize('com_teams_leave_title', { team: team.name })
            : localize('com_teams_remove_title', { name: asked?.name ?? '' })
        }
        confirmLabel={localize(asked?.you ? 'com_teams_leave' : 'com_teams_remove')}
        busy={asking.isLoading}
        error={asking.error != null ? localize(teamErrorKey(asking.error)) : null}
        onConfirm={() => {
          if (asked) {
            asking.mutate(asked.userId, {
              onSuccess: () => {
                removed.current = true;
                setAsked(null);
              },
            });
          }
        }}
        /* The button that asked went with the person: the focus goes to the list's title. */
        onCloseAutoFocus={(event) => {
          if (removed.current) {
            removed.current = false;
            event.preventDefault();
            focusOn('list');
          }
        }}
      >
        <p>
          {asked?.you
            ? localize('com_teams_leave_body', { team: team.name })
            : localize('com_teams_remove_body', { name: asked?.name ?? '', team: team.name })}
        </p>
      </ConfirmDialog>
    </div>
  );
}
