import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, Checklist, DANGER } from '../ui';
import { PersonCell } from '../PersonMark';
import type { PeopleProfiles } from '../usePeople';
import { problemText } from '../useTenantSettings';
import { useUpdateBrowser } from '../useBrowsers';
import type { BrowserProfile } from '../useBrowsers';
import { FullControl } from './FullControl';
import { SiteChips } from './SiteChips';
import { formatDay, formatWhen } from '~/utils';

export type VoiceOption = { id: string; label: string };

type Props = {
  profile: BrowserProfile;
  /** Whether this is the administrator's list: the owner is shown and, for whoever may change settings, given away from here. */
  admin: boolean;
  /** Whether the signed-in person may give the browser to somebody else (`settings.write`). */
  canGive: boolean;
  /** The people a browser may be given to, lowercase, and what is known of each. */
  owners: string[];
  people: PeopleProfiles;
  /** The signed-in person's own address: the full-control block is theirs only where they own the browser. */
  me?: string;
  /** The voices that may be chosen: every voice for an administrator, the person's own for anyone else. */
  voices: VoiceOption[];
  /** The apply job of a change to the voices: the shell shows its status. */
  onJob: (id: string) => void;
  onImport: () => void;
  onRefresh: () => void;
  onRename: () => void;
  onRemove: () => void;
};

/** Why Remove does what it does here: it removes a made profile, a made one in use waits for its connector, an operator's profile is the tenant file's. */
function removeHint(profile: BrowserProfile) {
  if (profile.removable) {
    return 'com_tenant_settings_browsers_remove_what' as const;
  }
  return profile.createdHere
    ? ('com_tenant_settings_browsers_remove_in_use' as const)
    : ('com_tenant_settings_browsers_remove_operator' as const);
}

/**
 * What a row opens: who has the browser, which voices use it, what it is signed in to, the address a coding agent drives it with, and the
 * actions that are not the row's own (cookies, its name, a read of the browser) and Remove. Each part saves on its own button, so choosing a voice
 * never gives the browser away and the other way round.
 */
export function ProfilePanel({
  profile,
  admin,
  canGive,
  owners,
  people,
  me,
  voices,
  onJob,
  onImport,
  onRefresh,
  onRename,
  onRemove,
}: Props) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const update = useUpdateBrowser();
  const id = `browser-${profile.name}`;
  const offered = new Set(voices.map((voice) => voice.id));
  const current = profile.voices ?? [];
  // A voice the person may not use keeps what it has: it is sent back as it was, never dropped by a choice that could not show it.
  const kept = current.filter((voice) => !offered.has(voice));
  const [owner, setOwner] = useState(profile.owner ?? '');
  const [chosen, setChosen] = useState(current.filter((voice) => offered.has(voice)));
  const [saved, setSaved] = useState<'owner' | 'voices' | 'headed' | null>(null);

  const choices = [...new Set([...(profile.owner ? [profile.owner] : []), ...owners])];
  const giving = canGive && owner !== '' && owner !== (profile.owner ?? '');
  const voicesChanged =
    chosen.length !== current.filter((voice) => offered.has(voice)).length ||
    chosen.some((voice) => !current.includes(voice));
  const nameOf = (email: string) => people[email.toLowerCase()]?.name ?? email;
  const mine = profile.mine || (me !== undefined && profile.owner === me.toLowerCase());
  const failure = update.isError
    ? problemText(update.error) || localize('com_tenant_settings_error')
    : null;

  const done =
    (which: 'owner' | 'voices' | 'headed') =>
    (result: { change: { job: string | null } | null }) => {
      setSaved(which);
      if (result.change?.job) onJob(result.change.job);
    };
  const give = () => {
    setSaved(null);
    update.mutate({ name: profile.name, owner }, { onSuccess: done('owner') });
  };
  const setHeaded = (headed: boolean) => {
    setSaved(null);
    update.mutate({ name: profile.name, headed }, { onSuccess: done('headed') });
  };
  const saveVoices = () => {
    setSaved(null);
    update.mutate(
      { name: profile.name, voices: [...chosen, ...kept] },
      { onSuccess: done('voices') },
    );
  };

  return (
    <div className="grid gap-x-6 gap-y-5 md:grid-cols-2" data-testid={`${id}-panel`}>
      <div className="flex min-w-0 flex-col gap-5">
        {admin && choices.length > 0 ? (
          <fieldset disabled={!canGive || update.isLoading} className="min-w-0">
            <legend className="text-sm font-medium">
              {localize('com_tenant_settings_browsers_owner')}
            </legend>
            <ul className="mt-1 flex flex-col">
              {choices.map((email) => (
                <li key={email}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 py-1.5">
                    <input
                      type="radio"
                      name={`${id}-owner`}
                      className="h-5 w-5 shrink-0"
                      checked={owner === email}
                      onChange={() => {
                        setOwner(email);
                        setSaved(null);
                      }}
                    />
                    <PersonCell email={email} profiles={people} />
                    {email === profile.owner ? (
                      <span className="border-border-light bg-surface-secondary text-text-secondary rounded-full border px-2 py-0.5 text-xs">
                        {localize('com_tenant_settings_browsers_owner_current')}
                      </span>
                    ) : null}
                  </label>
                </li>
              ))}
            </ul>
            {giving ? (
              <>
                <p className="text-text-secondary mt-1 text-xs">
                  {localize('com_tenant_settings_browsers_give_help', {
                    to: nameOf(owner),
                    from: profile.owner ? nameOf(profile.owner) : '',
                  })}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button type="button" className="min-h-11" onClick={give}>
                    {localize('com_tenant_settings_browsers_give', { to: nameOf(owner) })}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    onClick={() => setOwner(profile.owner ?? '')}
                  >
                    {localize('com_ui_cancel')}
                  </Button>
                </div>
              </>
            ) : null}
            {saved === 'owner' && !giving ? (
              <p role="status" className="text-status-success mt-1 text-xs">
                {localize('com_tenant_settings_browsers_given')}
              </p>
            ) : null}
          </fieldset>
        ) : null}

        <div className="min-w-0">
          <Checklist
            legend={localize('com_connections_editor_voices_title')}
            help={localize('com_tenant_settings_browsers_voices_help')}
            empty={localize('com_tenant_settings_browsers_voices_none')}
            options={voices.map((voice) => ({ value: voice.id, label: voice.label }))}
            value={chosen}
            disabled={update.isLoading}
            onChange={(next) => {
              setChosen(next);
              setSaved(null);
            }}
          />
          {voicesChanged ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                className="min-h-11"
                loading={update.isLoading}
                onClick={saveVoices}
              >
                {localize('com_ui_save')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                onClick={() => setChosen(current.filter((voice) => offered.has(voice)))}
              >
                {localize('com_ui_cancel')}
              </Button>
            </div>
          ) : null}
          {saved === 'voices' && !voicesChanged ? (
            <p role="status" className="text-status-success text-xs">
              {localize('com_tenant_settings_browsers_voices_saved')}
            </p>
          ) : null}
        </div>

        {profile.canManage ? (
          <fieldset disabled={update.isLoading} className="min-w-0">
            <legend className="text-sm font-medium">
              {localize('com_tenant_settings_browsers_headed_title')}
            </legend>
            <label className="flex min-h-11 cursor-pointer items-center gap-2.5 py-1.5">
              <input
                type="checkbox"
                className="h-5 w-5 shrink-0"
                data-testid={`${id}-headed`}
                checked={profile.headed === true}
                onChange={(event) => setHeaded(event.target.checked)}
              />
              <span className="text-sm">
                {localize('com_tenant_settings_browsers_headed_label')}
              </span>
            </label>
            <p className="text-text-secondary text-xs">
              {localize('com_tenant_settings_browsers_headed_help')}
            </p>
            {saved === 'headed' ? (
              <p role="status" className="text-status-success mt-1 text-xs">
                {localize(
                  profile.headed
                    ? 'com_tenant_settings_browsers_headed_saved'
                    : 'com_tenant_settings_browsers_headless_saved',
                )}
              </p>
            ) : null}
          </fieldset>
        ) : null}

        {failure ? (
          <Callout tone="error" role="alert" icon>
            {failure}
          </Callout>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-5">
        <div className="min-w-0">
          <p className="mb-1.5 text-sm font-medium">
            {localize('com_tenant_settings_browsers_accounts')}
          </p>
          <SiteChips profile={profile} />
          {profile.accountsCheckedAt ? (
            <p className="text-text-secondary mt-1.5 text-xs">
              {localize('com_tenant_settings_browsers_checked', {
                when: formatWhen(profile.accountsCheckedAt, i18n.language),
              })}
            </p>
          ) : null}
          {profile.imported ? (
            <p className="text-text-secondary mt-0.5 text-xs break-words">
              {localize('com_tenant_settings_browsers_imported_line', {
                date: formatDay(profile.imported.at, i18n.language),
                sites: `${profile.imported.domains.slice(0, 6).join(', ')}${profile.imported.domains.length > 6 ? ', ...' : ''}`,
              })}
            </p>
          ) : null}
        </div>

        {mine ? (
          <FullControl name={profile.name} />
        ) : (
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_browsers_control_owner_only')}
          </p>
        )}

        {profile.canManage ? (
          <div className="min-w-0">
            <p className="mb-1.5 text-sm font-medium">
              {localize('com_tenant_settings_browsers_more')}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" onClick={onImport}>
                {localize('com_tenant_settings_browsers_import')}
              </Button>
              <Button type="button" variant="outline" className="min-h-11" onClick={onRename}>
                {localize('com_tenant_settings_browsers_rename')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                disabled={profile.state === 'down'}
                onClick={onRefresh}
              >
                {localize('com_tenant_settings_browsers_refresh')}
              </Button>
            </div>
          </div>
        ) : null}

        {profile.canManage ? (
          <div className="min-w-0">
            <p className="mb-1 text-sm font-medium">
              {localize('com_tenant_settings_browsers_remove')}
            </p>
            <p id={`${id}-keep`} className="text-text-secondary mb-2 text-xs">
              {localize(removeHint(profile))}
            </p>
            <Button
              type="button"
              variant="outline"
              className={DANGER}
              disabled={!profile.removable}
              aria-describedby={`${id}-keep`}
              onClick={onRemove}
            >
              {localize('com_tenant_settings_browsers_remove')}
            </Button>
          </div>
        ) : (
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_browsers_cannot_manage')}
          </p>
        )}
      </div>
    </div>
  );
}
