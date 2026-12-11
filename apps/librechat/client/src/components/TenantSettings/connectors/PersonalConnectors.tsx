import { Link } from 'react-router-dom';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { readableName } from '../labels';
import { Block, Callout } from '../ui';
import { Cell, Grid, GridRow } from '../models/Grid';
import { PersonCell } from '../PersonMark';
import { usePeopleProfiles } from '../usePeople';
import type { PersonalConnector } from '../types';

/**
 * The connectors people added for themselves (LOR-838), as an administrator sees them: the name and the owner, nothing else. They are
 * the owner's: an administrator cannot use, test, edit or remove them, so the rows carry no control and do not open. The reader's own
 * (LOR-839) are not listed as somebody else's: one line says how many there are and leads to the Connections page, where they are managed.
 */
export function PersonalConnectors({ people }: { people: PersonalConnector[] }) {
  const t = useLocalize();
  const profiles = usePeopleProfiles(true);
  const mine = people.filter((each) => each.mine === true).length;
  const others = people.filter((each) => each.mine !== true);
  const title = t('com_tenant_settings_connectors_personal_title');
  return (
    <>
      {mine > 0 ? (
        <Callout tone="info" className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="min-w-0 flex-1">
            {t(
              mine === 1
                ? 'com_tenant_settings_connectors_personal_mine_one'
                : 'com_tenant_settings_connectors_personal_mine_other',
              { count: mine },
            )}
          </span>
          <Link
            to="/settings?area=my-connections"
            className="inline-flex min-h-11 items-center rounded-lg px-1 font-medium underline underline-offset-2"
          >
            {t('com_tenant_settings_connectors_personal_mine_open')}
          </Link>
        </Callout>
      ) : null}
      {others.length > 0 ? (
        <Block title={title} help={t('com_tenant_settings_connectors_personal_help')}>
          <Grid
            label={title}
            columns="owned"
            testId="personal-connectors-grid"
            headers={[
              { id: 'name', label: t('com_tenant_settings_connectors_personal_col_name') },
              { id: 'owner', label: t('com_tenant_settings_connectors_personal_col_owner') },
            ]}
          >
            {others.map((each) => (
              <GridRow
                key={`${each.owner}/${each.name}`}
                columns="owned"
                testId={`personal-${each.name}`}
              >
                <Cell>
                  <div className="flex min-w-0 items-center gap-3">
                    <Logo
                      logo={{ kind: 'connector', name: each.name }}
                      name={readableName(each.name)}
                      hue={each.name}
                    />
                    <span className="min-w-0 text-sm font-semibold break-words">
                      {readableName(each.name)}
                    </span>
                  </div>
                </Cell>
                <Cell label={t('com_tenant_settings_connectors_personal_col_owner')}>
                  <PersonCell email={each.owner} profiles={profiles} />
                </Cell>
              </GridRow>
            ))}
          </Grid>
        </Block>
      ) : null}
    </>
  );
}
