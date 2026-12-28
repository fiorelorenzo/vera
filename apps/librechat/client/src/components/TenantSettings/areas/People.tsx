import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, EmptyState } from '@librechat/client';
import { UsersRound } from 'lucide-react';
import { Field } from '../Fields';
import { AccountsBlock } from '../people/AccountsBlock';
import { nodeAt, serverTitle } from '../labels';
import { barCount, currentValue } from '../ops';
import { AddPersonDialog } from '../people/AddPersonDialog';
import { AddRoleDialog } from '../people/AddRoleDialog';
import { ChangeAddressDialog } from '../people/ChangeAddressDialog';
import { useInvites } from '../people/invites';
import type { LinkKind } from '../people/invites';
import { EndAccessDialog } from '../people/EndAccessDialog';
import { EraseDialog } from '../people/EraseDialog';
import { ErasuresBlock } from '../people/ErasuresBlock';
import { useErasures } from '~/components/Erasure/erasure';
import { GuestsPanel } from '../people/GuestsPanel';
import { LinkDialog } from '../people/LinkDialog';
import { browsersWithoutOwner, ownerOf } from '../people/ops';
import { agentsModeOf } from '../voices/AgentsChoice';
import { useReachOptions } from '../people/Pickers';
import { MemberCard, RoleCard } from '../people/RoleCard';
import { useLocalize } from '~/hooks';
import { PersonMark } from '../PersonMark';
import { useMemoryCounts, usePeopleProfiles } from '../usePeople';
import { AreaIntro, Block, Callout, Disclosure } from '../ui';
import type { AreaProps } from './types';

/** Which dialog is open; `n` counts openings, so each one mounts fresh and starts on its first step with nothing typed. */
type Dialog = { n: number; open: boolean; role: number | null };
const CLOSED: Dialog = { n: 0, open: false, role: null };
/** A link being made for a person already listed: who, which kind, and the role they are in. */
type LinkTarget = { n: number; open: boolean; email: string; kind: LinkKind; role: string };
const NO_LINK: LinkTarget = { n: 0, open: false, email: '', kind: 'invite', role: '' };
/** Changing a person's address: whose, and the role they are in (none for the owner). */
type AddressTarget = { n: number; open: boolean; email: string; role: string | null };
const NO_ADDRESS: AddressTarget = { n: 0, open: false, email: '', role: null };
/** Ending a person's access: who, and the role they are in. */
type EndTarget = { n: number; open: boolean; email: string; role: string };
const NO_END: EndTarget = { n: 0, open: false, email: '', role: '' };
/** Erasing a person: whose. */
type EraseTarget = { n: number; open: boolean; email: string };
const NO_ERASE: EraseTarget = { n: 0, open: false, email: '' };

/**
 * Users and roles: the owner, each role with its people and what it may do and reach, what everyone else may do, and
 * two dialogs that add a person or a role at once. Every write needs `users.manage`; the
 * service checks it again, and refuses to hand out more than the person holds.
 */
export default function People(p: AreaProps) {
  const t = useLocalize();
  const { config } = p.state;
  const canManage = p.state.capabilities.includes('users.manage');
  const roles: Array<Record<string, any>> = Array.isArray(config.roles) ? config.roles : [];
  const options = useReachOptions(config, p.lang, p.state.ownServices);
  const [person, setPerson] = useState<Dialog>(CLOSED);
  const [role, setRole] = useState<Dialog>(CLOSED);
  const [link, setLink] = useState<LinkTarget>(NO_LINK);
  const [ending, setEnding] = useState<EndTarget>(NO_END);
  const [erasing, setErasing] = useState<EraseTarget>(NO_ERASE);
  const erasures = useErasures(canManage).data;
  const openErase = (email: string) => setErasing((d) => ({ n: d.n + 1, open: true, email }));
  const [address, setAddress] = useState<AddressTarget>(NO_ADDRESS);
  const openAddress = (email: string, roleName: string | null) =>
    setAddress((d) => ({ n: d.n + 1, open: true, email, role: roleName }));
  // Staged edits address list items by position: a change made at once to the lists would move them, so the bar is saved or discarded first.
  const barHolds = barCount(p.staged) > 0;
  const { i18n } = useTranslation();
  const invites = useInvites(canManage).data;
  const profiles = usePeopleProfiles(true);
  const memory = useMemoryCounts(canManage);
  const openPerson = (roleIndex: number | null) =>
    setPerson((d) => ({ n: d.n + 1, open: true, role: roleIndex }));
  const openRole = () => setRole((d) => ({ ...d, n: d.n + 1, open: true }));

  const owner = ownerOf(config);
  const ownerMemories = owner ? memory?.counts[owner] : undefined;
  const orphans = browsersWithoutOwner(config);
  const agents = agentsModeOf(currentValue(config, p.staged, ['access', 'agents']));
  /* With one builder a role's own-agents row decides nothing: everybody makes agents on the Agents page. */
  const cardProps = {
    config,
    staged: p.staged,
    canManage,
    options,
    personal: !p.oneBuilder && agents === 'personal',
    onChange: p.onChange,
    profiles,
    memory,
  };

  return (
    <div>
      <AreaIntro
        title={t('com_tenant_settings_people_title')}
        text={t('com_tenant_settings_people_intro')}
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              className="min-h-11"
              disabled={!canManage}
              onClick={() => openPerson(null)}
            >
              {t('com_tenant_settings_people_add_person')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!canManage}
              onClick={openRole}
            >
              {t('com_tenant_settings_people_add_role')}
            </Button>
          </div>
        }
      />
      {canManage ? null : (
        <Callout tone="info" className="mb-5">
          {t('com_tenant_settings_people_denied')}
        </Callout>
      )}

      <Block
        title={t('com_tenant_settings_people_who')}
        help={t('com_tenant_settings_people_who_help')}
      >
        <div className="border-border-light mb-3 flex items-start gap-2.5 rounded-lg border px-4 py-3 text-sm">
          {owner ? (
            <PersonMark
              email={owner}
              name={profiles[owner]?.name}
              avatar={profiles[owner]?.avatar}
              className="mt-0.5"
            />
          ) : null}
          <p className="min-w-0">
            {owner
              ? t('com_tenant_settings_people_owner', {
                  email: profiles[owner]?.name ? `${profiles[owner].name} · ${owner}` : owner,
                })
              : t('com_tenant_settings_people_owner_none')}
            {memory?.available && typeof ownerMemories === 'number' ? (
              <span className="text-text-secondary block text-xs">
                {t('com_tenant_settings_people_memory_count', { count: ownerMemories })}
              </span>
            ) : null}
          </p>
          {owner ? (
            <Button
              type="button"
              variant="outline"
              className="ml-auto min-h-11"
              disabled={!canManage || barHolds}
              title={barHolds ? t('com_tenant_settings_people_address_blocked') : undefined}
              aria-label={t('com_tenant_settings_people_address_label', { email: owner })}
              onClick={() => openAddress(owner, null)}
            >
              {t('com_tenant_settings_people_address_button')}
            </Button>
          ) : null}
        </div>
        {roles.length === 0 ? (
          <EmptyState
            icon={UsersRound}
            description={t('com_tenant_settings_people_roles_none')}
            action={
              <Button type="button" className="min-h-11" disabled={!canManage} onClick={openRole}>
                {t('com_tenant_settings_people_add_role')}
              </Button>
            }
          />
        ) : (
          <div className="flex flex-col gap-4">
            {roles.map((candidate, i) => (
              <RoleCard
                key={String(candidate.name)}
                index={i}
                onAddPerson={openPerson}
                invites={invites}
                language={i18n.language}
                onLink={(email, kind, roleName) =>
                  setLink((d) => ({ n: d.n + 1, open: true, email, kind, role: roleName }))
                }
                onEndAccess={(email, roleName) =>
                  setEnding((d) => ({ n: d.n + 1, open: true, email, role: roleName }))
                }
                onChangeAddress={openAddress}
                {...cardProps}
              />
            ))}
          </div>
        )}
      </Block>

      <Block
        title={t('com_tenant_settings_people_member_title')}
        help={t(
          invites?.joinPolicy === 'roster'
            ? 'com_tenant_settings_people_member_help_roster'
            : 'com_tenant_settings_people_member_help',
        )}
      >
        <MemberCard {...cardProps} />
      </Block>

      <AccountsBlock
        config={config}
        staged={p.staged}
        canManage={canManage}
        onChange={p.onChange}
      />

      {canManage ? (
        <Block
          title={t('com_tenant_settings_guests_title')}
          help={t('com_tenant_settings_guests_help')}
        >
          <GuestsPanel language={i18n.language} />
        </Block>
      ) : null}

      {canManage && erasures ? (
        <ErasuresBlock list={erasures} language={i18n.language} onErase={openErase} />
      ) : null}

      {orphans.length === 0 ? null : (
        <Callout tone="warn" className="mb-5">
          {t('com_tenant_settings_people_multi_need_browsers', {
            names: orphans.map((server) => serverTitle(server, p.lang)).join(', '),
          })}
        </Callout>
      )}

      <Disclosure>
        <fieldset disabled={!canManage} className="min-w-0">
          <legend className="sr-only">{t('com_tenant_settings_people_title')}</legend>
          {roles.map((candidate, i) => (
            <div key={String(candidate.name)} className="border-border-light border-b py-2">
              <h4 className="pt-2 text-sm font-semibold">
                {t('com_tenant_settings_people_advanced_role', { name: String(candidate.name) })}
              </h4>
              {(['capabilities', 'system'] as const).map((key) => (
                <Field
                  key={key}
                  id={`people-r${i}-${key}`}
                  node={nodeAt(p.schema, ['roles', i, key])}
                  path={['roles', i, key]}
                  config={config}
                  staged={p.staged}
                  lang={p.lang}
                  onChange={p.onChange}
                />
              ))}
            </div>
          ))}
          <Field
            id="people-owner-user-id"
            node={nodeAt(p.schema, ['access', 'ownerUserId'])}
            path={['access', 'ownerUserId']}
            config={config}
            staged={p.staged}
            lang={p.lang}
            onChange={p.onChange}
          />
          <Field
            id="people-session-days"
            node={nodeAt(p.schema, ['access', 'sessionDays'])}
            path={['access', 'sessionDays']}
            config={config}
            staged={p.staged}
            lang={p.lang}
            onChange={p.onChange}
          />
        </fieldset>
      </Disclosure>

      <AddPersonDialog
        key={`person-${person.n}`}
        open={person.open}
        onClose={() => setPerson((d) => ({ ...d, open: false }))}
        config={config}
        revision={p.state.revision}
        initialRole={person.role}
        onJob={p.onJob}
        onAddRole={openRole}
        invites={invites}
        language={i18n.language}
      />
      <LinkDialog
        key={`link-${link.n}`}
        open={link.open}
        onClose={() => setLink((d) => ({ ...d, open: false }))}
        email={link.email}
        kind={link.kind}
        roleName={link.role}
        state={invites}
        language={i18n.language}
      />
      <EndAccessDialog
        key={`end-${ending.n}`}
        open={ending.open}
        onClose={() => setEnding((d) => ({ ...d, open: false }))}
        email={ending.email}
        roleName={ending.role}
        onJob={p.onJob}
        onErase={
          erasures?.available
            ? (email) => {
                setEnding((d) => ({ ...d, open: false }));
                openErase(email);
              }
            : undefined
        }
      />
      <EraseDialog
        key={`erase-${erasing.n}`}
        open={erasing.open}
        onClose={() => setErasing((d) => ({ ...d, open: false }))}
        email={erasing.email}
      />
      <ChangeAddressDialog
        key={`address-${address.n}`}
        open={address.open}
        onClose={() => setAddress((d) => ({ ...d, open: false }))}
        email={address.email}
        roleName={address.role}
        config={config}
        schema={p.schema}
        onJob={p.onJob}
      />
      <AddRoleDialog
        key={`role-${role.n}`}
        open={role.open}
        onClose={() => setRole((d) => ({ ...d, open: false }))}
        config={config}
        revision={p.state.revision}
        options={options}
        onJob={p.onJob}
      />
    </div>
  );
}
