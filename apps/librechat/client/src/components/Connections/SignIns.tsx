import { Button } from '@librechat/client';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { connectorLogo, hostOf, serverTitle } from '~/components/TenantSettings/labels';
import { ENTER } from '~/components/TenantSettings/ui';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';
import {
  SIGN_IN_FIX,
  SignInBadge,
  sharedSignIn,
} from '~/components/TenantSettings/connectors/signInState';
import type { SharedStatus } from '~/components/TenantSettings/connectors/signInState';

type Props = {
  /** The installation's shared connectors the person signs in to with their own account, as the service lists them (full entries). */
  servers: Array<Record<string, any>>;
  lang: string;
  /** What the head says of each connector for this person, by name; absent while it is read (every row then says Not connected). */
  statuses?: Record<string, SharedStatus>;
  /** Reopens the connector wizard at its Check step, where the sign-in is. */
  onSignIn: (name: string) => void;
};

/**
 * The installation's connectors that each person signs in to with their own account: the connector is shared, the account is yours, so the
 * assistant acts as you. Each row has the connector's mark and name, the state of the person's sign-in (colour, icon and words) and the action that fixes it,
 * which opens the same Check step the wizards end on. A connected row has nothing to fix.
 */
export function SignIns({ servers, lang, statuses, onSignIn }: Props) {
  const localize = useLocalize();
  return (
    <Grid
      label={localize('com_connections_signins_title')}
      columns="accounts"
      testId="signins-grid"
      headers={[
        { id: 'name', label: localize('com_connections_col_connector') },
        { id: 'address', label: localize('com_connections_col_address') },
        { id: 'state', label: localize('com_tenant_settings_cw_col_state') },
        { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
      ]}
    >
      {servers.map((server) => {
        const name = String(server.name);
        const title = serverTitle(server, lang);
        const state = sharedSignIn(statuses?.[name]);
        const fix =
          state === 'connected' ? null : SIGN_IN_FIX[state as Exclude<typeof state, 'connected'>];
        return (
          <GridRow key={name} columns="accounts" testId={`signin-${name}`} className={ENTER}>
            <Cell>
              <div className="flex min-w-0 items-center gap-3">
                <Logo logo={connectorLogo(server)} name={title} hue={name} />
                <span className="block min-w-0 text-sm font-semibold break-words">{title}</span>
              </div>
            </Cell>
            <Cell label={localize('com_connections_col_address')} className="text-sm break-all">
              {hostOf(server)}
            </Cell>
            <Cell label={localize('com_tenant_settings_cw_col_state')}>
              <SignInBadge state={state} testId={`signin-state-${name}`} />
            </Cell>
            <Cell actions>
              {fix ? (
                <Button
                  type="button"
                  className="min-h-11"
                  aria-label={localize(fix.label, { name: title })}
                  onClick={() => onSignIn(name)}
                >
                  {localize(fix.text)}
                </Button>
              ) : null}
            </Cell>
          </GridRow>
        );
      })}
    </Grid>
  );
}
