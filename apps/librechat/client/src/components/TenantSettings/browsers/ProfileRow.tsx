import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleMinus, Settings2 } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import { ENTER } from '../ui';
import { RowMenu } from '../RowMenu';
import { Cell, GridRow } from '../models/Grid';
import type { BrowserProfile } from '../useBrowsers';
import { browserName } from './browserName';
import { SiteChips } from './SiteChips';

/** How many sites a row names before "N more": the panel has them all. */
const ROW_SITES = 2;

/** A state is a colour, an icon and words, never one alone: the shared `StatusBadge` with the shared vocabulary. */
const STATE_LOOK = {
  up: LOOK.done,
  down: { tone: 'neutral', icon: CircleMinus },
  'signing-in': LOOK.waiting,
} as const;

const STATE_WORD = {
  up: 'com_tenant_settings_browsers_state_up',
  down: 'com_tenant_settings_browsers_state_down',
  'signing-in': 'com_tenant_settings_browsers_state_signing',
} as const;

/**
 * One browser profile as one row: its name, who has it (for an administrator), the voices that use it, the sites it is signed in to by
 * their logos, its state, and Sign in and Manage, which opens the panel. The same row is the person's own list, without the owner.
 */
export function ProfileRow({
  profile,
  owner,
  voiceNames = [],
  onSignIn,
  panel,
}: {
  profile: BrowserProfile;
  /** The owner's cell (a person with their mark); absent where the list is one person's own. */
  owner?: ReactNode;
  /** The names of the voices that use the profile. */
  voiceNames?: string[];
  onSignIn: () => void;
  /** What Manage opens under the row. */
  panel: ReactNode;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const { state } = profile;
  const look = STATE_LOOK[state];
  const shownName = browserName(profile, i18n.language);
  const reasonId = `browser-${profile.name}-reason`;
  const busy = state === 'signing-in';
  return (
    <GridRow
      columns={owner === undefined ? 'browsersOwn' : 'browsers'}
      testId={`browser-${profile.name}`}
      state={state}
      className={ENTER}
      panelId={panelId}
      panel={open ? <div className={ENTER}>{panel}</div> : undefined}
    >
      <Cell label={localize('com_tenant_settings_cw_col_browser')}>
        <span className="block text-sm font-semibold break-words">{shownName}</span>
        {shownName !== profile.name ? (
          <p className="text-text-secondary mt-0.5 text-xs break-words">
            {localize('com_tenant_settings_browsers_id_line', { id: profile.name })}
          </p>
        ) : null}
        {profile.purpose ? (
          <p className="text-text-secondary mt-0.5 text-xs break-words">{profile.purpose}</p>
        ) : null}
        <p className="text-text-secondary mt-0.5 text-xs break-words">
          {localize('com_tenant_settings_browsers_challenges', { n: profile.challenges7d ?? 0 })}
          {profile.headed ? ` · ${localize('com_tenant_settings_browsers_headed_badge')}` : ''}
        </p>
      </Cell>
      {owner === undefined ? null : (
        <Cell label={localize('com_tenant_settings_browsers_owner')}>
          {owner ?? (
            <span className="text-text-secondary text-sm">
              {localize('com_tenant_settings_browsers_owner_none')}
            </span>
          )}
        </Cell>
      )}
      <Cell label={localize('com_tenant_settings_browsers_used')} className="text-sm break-words">
        {voiceNames.length > 0 ? (
          voiceNames.join(', ')
        ) : (
          <span className="text-text-secondary">
            {localize('com_tenant_settings_browsers_voices_none_short')}
          </span>
        )}
      </Cell>
      <Cell label={localize('com_tenant_settings_browsers_accounts')}>
        <SiteChips profile={profile} limit={ROW_SITES} />
      </Cell>
      <Cell label={localize('com_tenant_settings_cw_col_state')}>
        <StatusBadge {...look} busy={busy} label={localize(STATE_WORD[state])} />
      </Cell>
      <Cell
        actions
        layout={owner === undefined ? 'row' : 'stack'}
        note={
          profile.canManage ? null : (
            <p id={reasonId} className="text-text-secondary text-xs md:text-right">
              {localize('com_tenant_settings_browsers_cannot_manage')}
            </p>
          )
        }
      >
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={busy}
          disabled={!profile.canManage}
          aria-describedby={profile.canManage ? undefined : reasonId}
          aria-label={localize('com_tenant_settings_browsers_sign_in_label', { name: shownName })}
          onClick={onSignIn}
        >
          {localize('com_tenant_settings_browsers_sign_in')}
        </Button>
        <RowMenu
          subject={shownName}
          testId={`browser-menu-${profile.name}`}
          items={[
            {
              id: 'manage',
              icon: Settings2,
              label: localize('com_tenant_settings_browsers_manage_label', { name: shownName }),
              onSelect: () => setOpen(!open),
            },
          ]}
        />
      </Cell>
    </GridRow>
  );
}
