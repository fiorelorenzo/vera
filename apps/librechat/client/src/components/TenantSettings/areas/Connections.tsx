import { useSearchParams } from 'react-router-dom';
import { ConnectionsTabs, panelId, tabFrom, tabId } from '~/components/Connections/ConnectionsTabs';
import { AccessTab } from '~/components/Connections/access/AccessTab';
import { useAccess } from '~/components/Connections/access/api';
import { TABS } from '~/components/Connections/tabs';
import type { ConnectionsTab } from '~/components/Connections/tabs';
import { isHeadConnector } from '../labels';
import { useAllMachines } from '../useAllMachines';
import { useBrowsers } from '../useBrowsers';
import { useRepos } from '../useRepos';
import Browsers from './Browsers';
import Connectors from './Connectors';
import Machines from './Machines';
import Repositories from './Repositories';
import type { AreaProps } from './types';

const BODY: Record<ConnectionsTab, (props: AreaProps) => JSX.Element | null> = {
  connectors: Connectors,
  browsers: Browsers,
  machines: Machines,
  repositories: Repositories,
  access: ({ lang }) => <AccessTab mine={false} lang={lang} />,
};

/**
 * Connections (LOR-943): the four areas Connectors, Browsers, Machines and Repositories as the tabs of one, the same tabs in the same order as a person's own
 * Connections page (LOR-922), here over everyone's: each tab's table has an owner column and a filter by person where the thing can be a person's, and the
 * installation's own parts (its connectors and keys, its GitHub app) stay where they were. The old `?area=connectors|browsers|machines|repositories` open the
 * matching tab (`areaFor`), so a wizard's `add`, `step` and `server`, and GitHub's return, reach the tab that reads them. A wizard replaces the tab it was
 * opened from, in place, as it always did, so the tabs are not drawn over it.
 */
export default function Connections(props: AreaProps) {
  const [params, setParams] = useSearchParams();
  const machines = useAllMachines(true);
  const browsers = useBrowsers(true);
  const asked = props.tab ?? params.get('tab');
  // Machines are for whoever manages people: the tab is offered where the head answers it, and kept while it is still being asked if it is the one wanted.
  const offered = TABS.filter(
    (tab) => tab !== 'machines' || machines.isSuccess || (machines.isLoading && asked === tab),
  );
  const tab = tabFrom(asked, offered);
  // Back from GitHub's install page, the repositories are not read until the service has forgotten its cached "not installed" (the Repositories tab does that).
  const repos = useRepos(tab !== 'repositories');
  const access = useAccess();
  const counts: Partial<Record<ConnectionsTab, number | null>> = {
    connectors: ((props.state.config.servers ?? []) as Array<Record<string, any>>).filter(
      isHeadConnector,
    ).length,
    browsers: browsers.data ? browsers.data.profiles.length : null,
    machines: machines.data ? machines.data.machines.length : null,
    repositories: repos.data ? repos.data.repos.length : null,
    access: access.data ? access.data.rows.length : null,
  };
  const choose = (next: ConnectionsTab) =>
    setParams(
      (current) => {
        const kept = new URLSearchParams(current);
        kept.set('area', 'connections');
        kept.set('tab', next);
        return kept;
      },
      { replace: true },
    );
  const Body = BODY[tab];
  const body = <Body {...props} />;
  if (params.has('add')) return <div className="max-w-2xl min-w-0">{body}</div>;
  return (
    <>
      <ConnectionsTabs admin tabs={offered} active={tab} counts={counts} onChange={choose} />
      <div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)} className="min-w-0">
        {body}
      </div>
    </>
  );
}
