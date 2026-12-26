import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLocalize } from '~/hooks';
import { Grid } from '../models/Grid';
import { PersonFilter, usePersonFilter } from '../PersonFilter';
import { PersonCell } from '../PersonMark';
import { usePeopleProfiles } from '../usePeople';
import { useRefreshAccounts } from '../useBrowsers';
import type { BrowserProfile } from '../useBrowsers';
import { ImportCookiesDialog } from './ImportCookiesDialog';
import { ProfilePanel } from './ProfilePanel';
import type { VoiceOption } from './ProfilePanel';
import { ProfileRow } from './ProfileRow';
import { RemoveProfileDialog } from './RemoveProfileDialog';
import { RenameProfileDialog } from './RenameProfileDialog';
import { readWizard, siteHost, writeWizard } from './wizardModel';

type Dialog = { kind: 'import' | 'remove' | 'rename'; name: string } | null;

type Props = {
  profiles: BrowserProfile[];
  /** The administrator's list: an owner column, a filter by person, and the owner given away from the panel. Off, it is one person's own browsers. */
  admin: boolean;
  /** The signed-in person may give a browser to somebody else (`settings.write`). */
  canGive?: boolean;
  /** The people a browser may be given to (lowercase emails). */
  owners?: string[];
  /** The voices that may be chosen for a browser: every voice for an administrator, the person's own for anyone else. */
  voices: VoiceOption[];
  /** Every voice's name by id, for the "Used by" column. */
  voiceNames: Record<string, string>;
  /** The signed-in person's address. */
  me?: string;
  onJob: (id: string) => void;
  /** The headed switch of each panel, staged in the bar (`ProfilePanel`); absent where there is no bar. */
  headed?: { names: string[]; onToggle: (name: string, headed: boolean) => void };
};

/**
 * The browsers of the installation, or of one person (`docs/develop/decisions.md` 2026-11-21): one table, the same rows, with the owner as a
 * column and a filter by person for an administrator and without either for a person's own list. A row's Manage opens its panel; Sign in opens the wizard
 * on that browser. The dialogs of the cookie import, the name and the removal are this table's, so the two pages that draw it share them.
 */
export function BrowsersTable({
  profiles,
  admin,
  canGive = false,
  owners = [],
  voices,
  voiceNames,
  me,
  onJob,
  headed,
}: Props) {
  const localize = useLocalize();
  const [, setParams] = useSearchParams();
  const refreshAccounts = useRefreshAccounts();
  const people = usePeopleProfiles(admin);
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  const current = dialog ? profiles.find((p) => p.name === dialog.name) : undefined;

  const counts = new Map<string, number>();
  for (const profile of profiles) {
    if (profile.owner) counts.set(profile.owner, (counts.get(profile.owner) ?? 0) + 1);
  }
  const filter = usePersonFilter(counts);
  const shown =
    admin && filter.person !== '' ? profiles.filter((p) => p.owner === filter.person) : profiles;

  /** "Sign in" on a row reopens the wizard on that browser, with the sites it already shows. */
  const signIn = (name: string) => {
    const known = profiles
      .find((p) => p.name === name)
      ?.accounts.map((a) => (a.host ? siteHost(a.host) : null))
      .filter((host): host is string => host !== null);
    setParams((now) =>
      writeWizard(now, {
        ...readWizard(new URLSearchParams()),
        profile: name,
        sites: [...new Set(known ?? [])],
      }),
    );
  };
  /** The owner cell: only an administrator's table has the column, and a profile nobody owns leaves it empty. */
  const ownerOf = (p: BrowserProfile) => {
    if (!admin) {
      return undefined;
    }
    if (!p.owner) {
      return null;
    }
    return (
      <PersonCell
        email={p.owner}
        profiles={people}
        suffix={p.mine ? localize('com_tenant_settings_browsers_you') : undefined}
      />
    );
  };

  return (
    <>
      {admin && filter.offered ? (
        <PersonFilter
          label={localize('com_tenant_settings_browsers_filter')}
          all={localize('com_tenant_settings_browsers_filter_all', { count: profiles.length })}
          counts={counts}
          person={filter.person}
          onChange={filter.setPerson}
          profiles={people}
        />
      ) : null}
      <Grid
        label={localize('com_tenant_settings_area_browsers')}
        columns={admin ? 'browsers' : 'browsersOwn'}
        testId="browsers-grid"
        headers={[
          { id: 'name', label: localize('com_tenant_settings_cw_col_browser') },
          ...(admin
            ? [{ id: 'owner', label: localize('com_tenant_settings_browsers_owner') }]
            : []),
          { id: 'used', label: localize('com_tenant_settings_browsers_used') },
          { id: 'sites', label: localize('com_tenant_settings_browsers_accounts') },
          { id: 'state', label: localize('com_tenant_settings_cw_col_state') },
          { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
        ]}
      >
        {shown.map((p) => (
          <ProfileRow
            key={p.name}
            profile={p}
            owner={ownerOf(p)}
            voiceNames={(p.voices ?? []).map((id) => voiceNames[id] ?? id)}
            onSignIn={() => signIn(p.name)}
            panel={
              <ProfilePanel
                profile={p}
                admin={admin}
                canGive={canGive}
                owners={owners}
                people={people}
                me={me}
                voices={voices}
                onJob={onJob}
                headed={headed}
                onImport={() => setDialog({ kind: 'import', name: p.name })}
                onRefresh={() => refreshAccounts.mutate({ name: p.name })}
                onRename={() => setDialog({ kind: 'rename', name: p.name })}
                onRemove={() => setDialog({ kind: 'remove', name: p.name })}
              />
            }
          />
        ))}
      </Grid>
      {dialog?.kind === 'rename' && current ? (
        <RenameProfileDialog profile={current} onClose={close} />
      ) : null}
      {dialog?.kind === 'remove' && current ? (
        <RemoveProfileDialog profile={current} onClose={close} />
      ) : null}
      {dialog?.kind === 'import' ? (
        <ImportCookiesDialog
          name={dialog.name}
          onClose={close}
          onCheck={(name) => {
            close();
            refreshAccounts.mutate({ name });
          }}
        />
      ) : null}
    </>
  );
}
