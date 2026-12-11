import { Button } from '@librechat/client';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { connectorLogo, hostOf, serverTitle } from '~/components/TenantSettings/labels';
import { ENTER } from '~/components/TenantSettings/ui';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';

type Props = {
  /** The installation's shared connectors the person signs in to with their own account, as the service lists them (full entries). */
  servers: Array<Record<string, any>>;
  lang: string;
  /** Reopens the connector wizard at its Check step, where the sign-in is. */
  onSignIn: (name: string) => void;
};

/**
 * The installation's connectors that each person signs in to with their own account: the connector is shared, the account is yours, so the
 * assistant acts as you. Each row has the connector's mark and name and a Sign in, which opens the same Check step the wizards end on.
 */
export function SignIns({ servers, lang, onSignIn }: Props) {
  const localize = useLocalize();
  return (
    <Grid
      label={localize('com_connections_signins_title')}
      columns="accounts"
      testId="signins-grid"
      headers={[
        { id: 'name', label: localize('com_connections_col_connector') },
        { id: 'address', label: localize('com_connections_col_address') },
        { id: 'access', label: localize('com_connections_col_access') },
        { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
      ]}
    >
      {servers.map((server) => {
        const name = String(server.name);
        const title = serverTitle(server, lang);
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
            <Cell
              label={localize('com_connections_col_access')}
              className="text-text-secondary text-sm break-words"
            >
              {localize('com_connections_signin_access')}
            </Cell>
            <Cell actions>
              <Button
                type="button"
                className="min-h-11"
                aria-label={localize('com_connections_sign_in_label', { name: title })}
                onClick={() => onSignIn(name)}
              >
                {localize('com_connections_sign_in')}
              </Button>
            </Cell>
          </GridRow>
        );
      })}
    </Grid>
  );
}
