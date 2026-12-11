import PageTabs, { pageTabId, pageTabPanelId } from '~/components/PageShell/PageTabs';
import { useLocalize } from '~/hooks';
import type { ConnectionsTab } from './tabs';

const PREFIX = 'connections';
export const tabId = (tab: ConnectionsTab) => pageTabId(PREFIX, tab);
export const panelId = (tab: ConnectionsTab) => pageTabPanelId(PREFIX, tab);

const LABEL = {
  connectors: 'com_connections_tab_connectors',
  browsers: 'com_connections_tab_browsers',
  machines: 'com_connections_tab_machines',
  repositories: 'com_connections_tab_repositories',
  access: 'com_connections_tab_access',
} as const;

/** A person's own page calls the same tab by what it holds for them: their own access. */
const MINE_LABEL = 'com_connections_tab_access_mine' as const;

/** The tab a `?tab=` value names, among the ones offered; the first when it names none of them. */
export function tabFrom(value: string | null, offered: readonly ConnectionsTab[]): ConnectionsTab {
  return offered.find((tab) => tab === value) ?? offered[0];
}

/**
 * The Connections section's kinds of thing, one at a time (LOR-922): underline tabs at the top of the content, each with its count. The tab is the
 * caller's to keep, in the address. The administrator's Connections area in Settings (LOR-943) draws the same tabs, so what a person finds on their
 * page is where an administrator looks.
 */
export function ConnectionsTabs({
  tabs,
  active,
  counts,
  onChange,
  admin = false,
}: {
  /** The tabs this person is offered, in order (a browser tab only where browsers are on). */
  tabs: readonly ConnectionsTab[];
  active: ConnectionsTab;
  /** A tab with no count (not known yet, or not counted) has none drawn. */
  counts: Partial<Record<ConnectionsTab, number | null>>;
  onChange: (tab: ConnectionsTab) => void;
  /** The administrator's Settings area has the same tabs over everyone's things: its tab list is named for that. */
  admin?: boolean;
}) {
  const localize = useLocalize();
  return (
    <PageTabs
      idPrefix={PREFIX}
      label={localize(
        admin ? 'com_tenant_settings_connections_tabs_label' : 'com_connections_tabs_label',
      )}
      tabs={tabs.map((tab) => ({
        id: tab,
        label: localize(tab === 'access' && !admin ? MINE_LABEL : LABEL[tab]),
        count: counts[tab],
      }))}
      active={active}
      onChange={onChange}
    />
  );
}
