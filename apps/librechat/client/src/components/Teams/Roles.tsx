/**
 * TENANT-ONLY. A team's roles: one table of what each role may do, changed cell by cell where the person may, and at a
 * phone's width one row for each role that opens its six permissions. A team's own roles are made, renamed and deleted here.
 */
import { useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronRight, Ellipsis, Plus } from 'lucide-react';
import {
  Input,
  Label,
  Button,
  Switch,
  Checkbox,
  OGDialog,
  DropdownPopup,
  buttonVariants,
  OGDialogTitle,
  OGDialogContent,
  OGDialogHeader,
} from '@librechat/client';
import type { TeamDetail, TeamRole } from '~/data-provider/Teams';
import {
  covers,
  roleName,
  roleSummary,
  teamErrorKey,
  TEAM_PERMISSIONS,
  PERMISSION_LABELS,
} from './model';
import type { TeamPermission } from './model';
import { teamsApi, useTeamWrite } from '~/data-provider/Teams';
import { usePagePhone } from '~/components/PageShell';
import { GRID, GRID_CELL, GRID_HEAD, GRID_HEAD_ROW, GRID_ROW, GRID_WRAP } from './grid';
import ConfirmDialog from './ConfirmDialog';
import { useLocalize } from '~/hooks';
import Waiting from './Waiting';
import { cn } from '~/utils';

const ROLE_NAME_MAX = 60;

/** Keeps the permissions in the order the head and the table list them. */
const ordered = (can: readonly string[]): string[] =>
  TEAM_PERMISSIONS.filter((permission) => can.includes(permission));

/** A new name for a role of the team's own, and for a new one what it may do, of what the person may themselves. */
function RoleForm({
  teamId,
  mine,
  role,
  onClose,
}: {
  teamId: string;
  mine: string[];
  /** The role being renamed; none for a new one. */
  role?: TeamRole;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const [name, setName] = useState(role?.name ?? '');
  const [can, setCan] = useState<string[]>([]);
  const save = useTeamWrite(async (value: string): Promise<void> => {
    if (role) {
      await teamsApi.changeRole(teamId, role.key, { name: value });
    } else {
      await teamsApi.addRole(teamId, { name: value, can: ordered(can) });
    }
  });

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      testId="team-role-form"
      title={localize(role ? 'com_teams_role_rename' : 'com_teams_role_new')}
      confirmLabel={localize(role ? 'com_ui_save' : 'com_teams_role_create')}
      busy={save.isLoading}
      disabled={!name.trim()}
      error={save.error != null ? localize(teamErrorKey(save.error)) : null}
      onConfirm={() => save.mutate(name.trim(), { onSuccess: onClose })}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-name`} className="text-sm font-medium">
          {localize('com_teams_role_name')}
        </Label>
        <Input
          id={`${id}-name`}
          value={name}
          maxLength={ROLE_NAME_MAX}
          onChange={(event) => setName(event.target.value)}
          className="w-full max-md:min-h-11"
        />
      </div>
      {role ? null : (
        <fieldset className="flex flex-col">
          <legend className="text-text-primary text-sm font-semibold">
            {localize('com_teams_role_can')}
          </legend>
          {TEAM_PERMISSIONS.filter((permission) => mine.includes(permission)).map((permission) => (
            <label key={permission} className="flex min-h-9 items-center gap-3 max-md:min-h-11">
              <Checkbox
                checked={can.includes(permission)}
                aria-label={localize(PERMISSION_LABELS[permission])}
                onCheckedChange={(checked) =>
                  setCan((held) =>
                    checked === true
                      ? [...held, permission]
                      : held.filter((one) => one !== permission),
                  )
                }
              />
              <span className="text-text-primary">{localize(PERMISSION_LABELS[permission])}</span>
            </label>
          ))}
        </fieldset>
      )}
    </ConfirmDialog>
  );
}

/** Deleting a role: refused while somebody or a pending invitation has it, and it says who has to be moved first. */
function RoleDelete({
  detail,
  role,
  onClose,
  onDeleted,
  onCloseAutoFocus,
}: {
  detail: TeamDetail;
  role: TeamRole;
  onClose: () => void;
  onDeleted: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const localize = useLocalize();
  /* At the hook: the role's column, and with it this dialog, may be gone before a call's own answer is heard. */
  const remove = useTeamWrite(() => teamsApi.removeRole(detail.team.id, role.key), {
    onSuccess: () => {
      onDeleted();
      onClose();
    },
  });
  const holders = detail.people.filter((person) => person.roles.includes(role.key));
  const invited = detail.invitations.filter((invite) => invite.roles.includes(role.key));
  const names = holders
    .map((person) => (person.you ? localize('com_teams_you') : person.name))
    .join(', ');
  const addresses = invited.map((invite) => invite.email).join(', ');
  const name = roleName(role, role.key, localize);

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      destructive
      testId="team-role-delete"
      title={localize('com_teams_role_delete_title', { role: name })}
      confirmLabel={localize('com_teams_role_delete')}
      busy={remove.isLoading}
      disabled={holders.length > 0 || invited.length > 0}
      error={remove.error != null ? localize(teamErrorKey(remove.error)) : null}
      onConfirm={() => remove.mutate()}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {names ? (
        <p className="text-text-primary">{localize('com_teams_role_held_by', { names })}</p>
      ) : null}
      {addresses ? (
        <p className="text-text-primary">
          {localize('com_teams_role_invited_with', { addresses })}
        </p>
      ) : null}
      {!names && !addresses ? <p>{localize('com_teams_role_delete_body')}</p> : null}
    </ConfirmDialog>
  );
}

type Doing = { kind: 'new' } | { kind: 'rename' | 'delete'; key: string } | null;

function RoleMenu({
  name,
  onRename,
  onDelete,
}: {
  name: string;
  onRename: () => void;
  onDelete: () => void;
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
          aria-label={localize('com_teams_role_options', { role: name })}
          className={cn(buttonVariants({ variant: 'ghost', size: 'icon-sm' }))}
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={[
        { id: `${menuId}-rename`, label: localize('com_teams_role_rename'), onClick: onRename },
        { id: `${menuId}-delete`, label: localize('com_teams_role_delete'), onClick: onDelete },
      ]}
    />
  );
}

export default function Roles({ detail }: { detail: TeamDetail }) {
  const localize = useLocalize();
  const phone = usePagePhone();
  const headingId = useId();
  const { team, roles } = detail;
  const [doing, setDoing] = useState<Doing>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const change = useTeamWrite(({ key, can }: { key: string; can: string[] }) =>
    teamsApi.changeRole(team.id, key, { can }),
  );

  const mine = team.can;
  const manages = team.kind !== 'home' && mine.includes('roles');
  /** The owner's role is never edited, and nobody edits a role holding a permission they lack. */
  const editable = (role: TeamRole) => manages && role.key !== 'owner' && covers(mine, role.can);
  /* While a change is on its way the cells stay where they are and keep the focus; another press is let go. */
  const toggle = (role: TeamRole, permission: TeamPermission) => {
    if (change.isLoading) {
      return;
    }
    change.mutate({
      key: role.key,
      can: role.can.includes(permission)
        ? role.can.filter((one) => one !== permission)
        : ordered([...role.can, permission]),
    });
  };
  /** A deleted role takes its column and the button that asked with it: the focus goes to the section's title. */
  const heading = useRef<HTMLHeadingElement>(null);
  const deleted = useRef(false);
  const refocus = (event: Event) => {
    if (!deleted.current) {
      return;
    }
    deleted.current = false;
    event.preventDefault();
    heading.current?.focus();
  };

  const picked = opened != null ? roles.find((role) => role.key === opened) : undefined;
  const target = doing && doing.kind !== 'new' ? roles.find((r) => r.key === doing.key) : undefined;
  const mark = (role: TeamRole) =>
    role.builtIn ? (
      <span className="text-text-secondary text-xs font-normal">
        {localize('com_teams_role_built_in')}
      </span>
    ) : null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <h2
          id={headingId}
          ref={heading}
          tabIndex={-1}
          className="text-text-primary text-sm font-semibold"
        >
          {localize('com_teams_roles')}
        </h2>
        {manages ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={() => setDoing({ kind: 'new' })}
          >
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_teams_role_new')}
          </Button>
        ) : null}
      </div>
      {change.error != null ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(teamErrorKey(change.error))}
        </p>
      ) : null}

      {phone ? (
        <div data-testid="team-roles">
          {roles.map((role) => (
            <button
              key={role.key}
              type="button"
              data-testid={`team-role-${role.key}`}
              onClick={() => setOpened(role.key)}
              className="border-border-light hover:bg-surface-hover focus-visible:outline-text-primary flex min-h-14 w-full items-center gap-3 border-b py-2 text-left focus-visible:outline focus-visible:outline-2"
            >
              <span className="min-w-0 flex-1">
                <span className="text-text-primary block text-sm font-medium">
                  {roleName(role, role.key, localize)} {mark(role)}
                </span>
                <span className="text-text-secondary block text-xs">
                  {roleSummary(role.can, localize)}
                </span>
              </span>
              <ChevronRight className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : (
        <div className={GRID_WRAP}>
          <table className={GRID} data-testid="team-roles">
            <thead>
              <tr className={GRID_HEAD_ROW}>
                <th scope="col" className={GRID_HEAD}>
                  {localize('com_teams_role_can')}
                </th>
                {roles.map((role) => {
                  const name = roleName(role, role.key, localize);
                  return (
                    <th
                      key={role.key}
                      scope="col"
                      className={GRID_HEAD}
                      data-testid={`team-role-${role.key}`}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 flex-col">
                          <span className="text-text-primary [overflow-wrap:anywhere]">{name}</span>
                          {mark(role)}
                        </span>
                        {editable(role) && !role.builtIn ? (
                          <RoleMenu
                            name={name}
                            onRename={() => setDoing({ kind: 'rename', key: role.key })}
                            onDelete={() => setDoing({ kind: 'delete', key: role.key })}
                          />
                        ) : null}
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {TEAM_PERMISSIONS.map((permission) => (
                <tr key={permission} className={GRID_ROW}>
                  <th scope="row" className={cn(GRID_CELL, 'font-medium')}>
                    {localize(PERMISSION_LABELS[permission])}
                  </th>
                  {roles.map((role) => {
                    const has = role.can.includes(permission);
                    const word = localize(has ? 'com_ui_yes' : 'com_ui_no');
                    const tone = has ? 'text-status-success font-semibold' : 'text-text-secondary';
                    return (
                      <td key={role.key} className={GRID_CELL}>
                        {editable(role) && mine.includes(permission) ? (
                          <Waiting on={change.isLoading}>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={has}
                              aria-label={`${roleName(role, role.key, localize)}: ${localize(PERMISSION_LABELS[permission])}`}
                              aria-disabled={change.isLoading}
                              onClick={() => toggle(role, permission)}
                              className={cn(
                                'border-border-medium hover:bg-surface-hover focus-visible:ring-text-primary min-h-8 min-w-12 rounded-md border px-2 focus-visible:ring-2 focus-visible:outline-none',
                                tone,
                              )}
                            >
                              {word}
                            </button>
                          </Waiting>
                        ) : (
                          <span className={tone}>{word}</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <OGDialog open={picked != null} onOpenChange={(next) => (next ? undefined : setOpened(null))}>
        <OGDialogContent
          aria-describedby={undefined}
          data-testid="team-role-dialog"
          className="flex max-h-[85dvh] w-11/12 max-w-md flex-col gap-3 overflow-y-auto"
        >
          {picked ? (
            <>
              <OGDialogHeader>
                <OGDialogTitle>{roleName(picked, picked.key, localize)}</OGDialogTitle>
              </OGDialogHeader>
              <div className="flex flex-col">
                {TEAM_PERMISSIONS.map((permission) => {
                  const label = localize(PERMISSION_LABELS[permission]);
                  return (
                    <div
                      key={permission}
                      className="border-border-light flex min-h-11 items-center justify-between gap-3 border-b text-sm"
                    >
                      <span>{label}</span>
                      {editable(picked) && mine.includes(permission) ? (
                        <Waiting on={change.isLoading}>
                          <Switch
                            aria-label={label}
                            checked={picked.can.includes(permission)}
                            aria-disabled={change.isLoading}
                            onCheckedChange={() => toggle(picked, permission)}
                          />
                        </Waiting>
                      ) : (
                        <span className="text-text-secondary">
                          {localize(picked.can.includes(permission) ? 'com_ui_yes' : 'com_ui_no')}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
              {change.error != null ? (
                <p role="alert" className="text-status-error text-sm">
                  {localize(teamErrorKey(change.error))}
                </p>
              ) : null}
              {editable(picked) && !picked.builtIn ? (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 flex-1"
                    onClick={() => {
                      setOpened(null);
                      setDoing({ kind: 'rename', key: picked.key });
                    }}
                  >
                    {localize('com_teams_role_rename')}
                  </Button>
                  <Button
                    type="button"
                    variant="reject"
                    className="min-h-11 flex-1"
                    onClick={() => {
                      setOpened(null);
                      setDoing({ kind: 'delete', key: picked.key });
                    }}
                  >
                    {localize('com_teams_role_delete')}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </OGDialogContent>
      </OGDialog>

      {doing?.kind === 'new' ? (
        <RoleForm teamId={team.id} mine={mine} onClose={() => setDoing(null)} />
      ) : null}
      {doing?.kind === 'rename' && target ? (
        <RoleForm teamId={team.id} mine={mine} role={target} onClose={() => setDoing(null)} />
      ) : null}
      {doing?.kind === 'delete' && target ? (
        <RoleDelete
          detail={detail}
          role={target}
          onClose={() => setDoing(null)}
          onDeleted={() => (deleted.current = true)}
          onCloseAutoFocus={refocus}
        />
      ) : null}
    </section>
  );
}
