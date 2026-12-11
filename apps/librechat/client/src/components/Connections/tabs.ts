/**
 * The tabs of the Connections page, a person's own and the administrator's area in Settings (LOR-943), which has the same ones. In a module of its
 * own with no React in it, so the pure rule that maps an old Settings address to a tab (`TenantSettings/models/pool.ts`) can import it.
 */
export const TABS = ['connectors', 'browsers', 'machines', 'repositories', 'access'] as const;
export type ConnectionsTab = (typeof TABS)[number];
