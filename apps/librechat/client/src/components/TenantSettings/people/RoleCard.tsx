import { useState } from 'react';
import { Button } from '@librechat/client';
import { barCount, currentValue } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { card, DANGER } from '../ui';
import { rowAction } from './invites';
import { MailNote } from './MailNote';
import { ownerOf } from './ops';
import type { InviteState, LinkKind } from './invites';
import { GrantsPicker, SectionsPicker, StoredReach, VoicePickerToggle } from './Pickers';
import type { PickOption } from '../ui';
import { useLocalize } from '~/hooks';
import { PersonMark } from '../PersonMark';
import type { MemoryCounts, PeopleProfiles } from '../usePeople';
import { formatWhen } from '~/utils';

type Reach = {
  voices: PickOption[];
  connectors: PickOption[];
  services?: ReadonlySet<string>;
};

type CardProps = {
  config: Record<string, any>;
  staged: Staged;
  canManage: boolean;
  options: Reach;
  /** People may build their own agents (`access.agents: personal`): the own-agents row of "What they see in Vera". */
  personal: boolean;
  onChange: (path: Path, value: unknown) => void;
  /** The names and avatars of the people: a member is shown by their avatar when they set one, else by their initials. */
  profiles?: PeopleProfiles;
  /** How many memories each person's own archive holds: a count, never a memory. Absent where the memory gate cannot be read. */
  memory?: MemoryCounts;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** What a set of people may do and reach, bound to the list at `base` (a role, or the built-in member role). */
function AccessFields({
  base,
  admin,
  config,
  staged,
  canManage,
  options,
  personal,
  onChange,
}: CardProps & { base: Path; admin?: boolean }) {
  const t = useLocalize();
  const at = (key: string) => currentValue(config, staged, [...base, key]);
  return (
    <>
      <GrantsPicker
        value={strings(at('grants'))}
        onChange={(next) => onChange([...base, 'grants'], next)}
        disabled={!canManage}
        everything={admin}
        outside={config.features?.outside === true}
      />
      <SectionsPicker
        value={at('sections')}
        onChange={(next) => onChange([...base, 'sections'], next)}
        disabled={!canManage}
        everything={admin}
        personal={personal}
      />
      {admin ? (
        <p className="text-text-secondary py-3 text-sm">
          {t('com_tenant_settings_people_admin_reach')}
        </p>
      ) : (
        <StoredReach
          voices={at('voices')}
          connectors={at('connectors')}
          options={options}
          onVoices={(next) => onChange([...base, 'voices'], next)}
          onConnectors={(next) => onChange([...base, 'connectors'], next)}
          disabled={!canManage}
        />
      )}
      <VoicePickerToggle
        value={at('voicePicker')}
        onChange={(next) => onChange([...base, 'voicePicker'], next)}
        disabled={!canManage}
      />
    </>
  );
}

/** One role: its name, the people in it (each removable after a question), and what they may do and reach. */
export function RoleCard({
  index,
  onAddPerson,
  invites,
  onLink,
  onEndAccess,
  onChangeAddress,
  language,
  ...p
}: CardProps & {
  index: number;
  onAddPerson: (roleIndex: number) => void;
  /** What the head says about links; a row offers one once it is known. */
  invites?: InviteState;
  onLink: (email: string, kind: LinkKind, role: string) => void;
  /** Asks to end a person's access completely: the area opens its own confirmation. */
  onEndAccess: (email: string, role: string) => void;
  /** Asks to change a person's address: the area opens its own dialog. */
  onChangeAddress: (email: string, role: string) => void;
  language: string;
}) {
  const t = useLocalize();
  const [asking, setAsking] = useState<string | null>(null);
  const role = (p.config.roles ?? [])[index] as Record<string, any>;
  const admin = role.admin === true;
  const name = String(role.name);
  const membersPath: Path = ['roles', index, 'members'];
  const members = strings(currentValue(p.config, p.staged, membersPath));
  return (
    <section aria-label={name} className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold break-words">{name}</h4>
          {admin ? (
            <span className="border-border-light bg-surface-secondary rounded-full border px-2.5 py-0.5 text-xs">
              {t('com_tenant_settings_people_everything_chip')}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={!p.canManage}
          onClick={() => onAddPerson(index)}
        >
          {t('com_tenant_settings_people_add_person')}
        </Button>
      </div>
      <div className="py-3">
        <h5 className="text-sm font-medium">{t('com_tenant_settings_people_members')}</h5>
        {members.length === 0 ? (
          <p className="text-text-secondary mt-1 text-sm">
            {t('com_tenant_settings_people_members_none')}
          </p>
        ) : (
          <ul className="divide-border-light mt-1 divide-y">
            {members.map((email) => {
              const action = rowAction(email, invites);
              const link = action && action.kind !== 'waiting' ? action : null;
              const known = email.toLowerCase();
              const count = p.memory?.counts[known];
              /* A new address waits to be confirmed by the link mailed to it. */
              const confirming = invites?.pending.some(
                (entry) => entry.kind === 'verify' && entry.email === known,
              );
              const mail =
                action?.pending || action?.kind === 'waiting' || confirming
                  ? invites?.mail?.last[known]
                  : undefined;
              return (
                <li
                  key={email}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1"
                >
                  <span className="flex min-w-0 flex-1 basis-48 items-start gap-2.5">
                    <PersonMark
                      email={email}
                      name={p.profiles?.[known]?.name}
                      avatar={p.profiles?.[known]?.avatar}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm break-all">
                        {p.profiles?.[known]?.name ? `${p.profiles[known].name} · ` : ''}
                        {email}
                      </span>
                      {p.memory?.available && typeof count === 'number' ? (
                        <span className="text-text-secondary block text-xs">
                          {t('com_tenant_settings_people_memory_count', { count })}
                        </span>
                      ) : null}
                      {action?.kind === 'waiting' ? (
                        <span className="text-text-secondary block text-xs">
                          {t('com_tenant_settings_people_member_waiting')}
                        </span>
                      ) : null}
                      {action?.kind === 'invite' ? (
                        <span className="text-text-secondary block text-xs">
                          {t('com_tenant_settings_people_member_no_account')}
                          {action.pending
                            ? ` · ${t('com_tenant_settings_people_member_link_until', {
                                date: formatWhen(action.pending.expiresAt, language),
                              })}`
                            : ''}
                        </span>
                      ) : null}
                      {action?.kind === 'reset' && action.pending ? (
                        <span className="text-text-secondary block text-xs">
                          {t('com_tenant_settings_people_member_link_until', {
                            date: formatWhen(action.pending.expiresAt, language),
                          })}
                        </span>
                      ) : null}
                      {confirming ? (
                        <span className="text-text-secondary block text-xs">
                          {t('com_tenant_settings_people_member_confirming')}
                        </span>
                      ) : null}
                      <MailNote mail={mail} />
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    {link && asking !== email ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11"
                        disabled={!p.canManage}
                        aria-label={t(
                          link.kind === 'invite'
                            ? 'com_tenant_settings_people_invite_label'
                            : 'com_tenant_settings_people_reset_label',
                          { email },
                        )}
                        onClick={() => onLink(email, link.kind, name)}
                      >
                        {t(
                          link.kind === 'invite'
                            ? 'com_tenant_settings_people_invite_button'
                            : 'com_tenant_settings_people_reset_button',
                        )}
                      </Button>
                    ) : null}
                    {asking === email ? null : (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11"
                        disabled={!p.canManage || barCount(p.staged) > 0}
                        title={
                          barCount(p.staged) > 0
                            ? t('com_tenant_settings_people_address_blocked')
                            : undefined
                        }
                        aria-label={t('com_tenant_settings_people_address_label', { email })}
                        onClick={() => onChangeAddress(email, name)}
                      >
                        {t('com_tenant_settings_people_address_button')}
                      </Button>
                    )}
                    {asking === email ? (
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm">
                          {t('com_tenant_settings_people_member_remove_ask', { email })}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          className={DANGER}
                          onClick={() => {
                            setAsking(null);
                            p.onChange(
                              membersPath,
                              members.filter((m) => m !== email),
                            );
                          }}
                        >
                          {t('com_ui_yes')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          onClick={() => setAsking(null)}
                        >
                          {t('com_ui_no')}
                        </Button>
                      </span>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        className={DANGER}
                        disabled={!p.canManage}
                        aria-label={t('com_tenant_settings_people_member_remove_label', {
                          email,
                          role: name,
                        })}
                        onClick={() => setAsking(email)}
                      >
                        {t('com_tenant_settings_people_member_remove')}
                      </Button>
                    )}
                    {asking === email || known === ownerOf(p.config) ? null : (
                      <Button
                        type="button"
                        variant="reject"
                        className="min-h-11"
                        disabled={!p.canManage}
                        aria-label={t('com_tenant_settings_people_end_label', { email })}
                        onClick={() => onEndAccess(email, name)}
                      >
                        {t('com_tenant_settings_people_end_button')}
                      </Button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <AccessFields {...p} base={['roles', index]} admin={admin} />
    </section>
  );
}

/**
 * Everyone who signs in and is in no role: the built-in member role, with the same three choices. Its heading is the block's, and so is
 * the landmark: a second region of the same name inside it made two landmarks a screen reader could not tell apart.
 */
export function MemberCard(p: CardProps) {
  return (
    <div className={card}>
      <AccessFields {...p} base={['access', 'member']} />
    </div>
  );
}
