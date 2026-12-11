import { useMemo } from 'react';
import { useGetStartupConfig } from '~/data-provider';

/**
 * The sections of the rail a role can be given (`SECTIONS` in `packages/core/capabilities.mjs`, LOR-696). `agents` is the person's
 * own agents in the builder, `connections` the MCP settings panel.
 */
export type TenantSection =
  | 'agents'
  | 'skills'
  | 'schedules'
  | 'files'
  | 'connections'
  | 'artifacts'
  | 'memory'
  | 'approvals';

/**
 * Whether the person sees `section`, given what the server answered (`/api/config`'s `sections`, from their role in the tenant
 * file). An answer with no list is a head that predates sections and shows every one. The server refuses a route of a section the
 * person lacks whatever this says; this only keeps the rail from offering it.
 */
export function sectionAllowed(sections: string[] | undefined, section: TenantSection): boolean {
  return sections == null || sections.includes(section);
}

/** `sees(section)` for the signed-in person. */
export default function useTenantSections() {
  const { data: startupConfig } = useGetStartupConfig();
  const sections = startupConfig?.sections;
  return useMemo(
    () => ({ sees: (section: TenantSection) => sectionAllowed(sections, section) }),
    [sections],
  );
}
