/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Vera's own tools wear an icon of the head's own icon set (lucide), not a service's mark (LOR-935, `docs/design/DECISIONS.md`): they are
 * no third party's. Which tool a server is comes from what it IS, never from a name the person gave it: a memory server by its `memory`
 * field (a per-person archive or the team's, whatever it is called); the installation's feature servers by the name the product requires of
 * them (`dispatch`, `pages`, `skills`, `artifacts`, `watch`, `escalation`, `websearch`).
 */
import { Brain, FileText, Globe, Hand, PanelsTopLeft, Radar, Rocket, Sparkles } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export const OWN_TOOL_ICONS = {
  memory: Brain,
  dispatch: Rocket,
  pages: FileText,
  skills: Sparkles,
  artifacts: PanelsTopLeft,
  watch: Radar,
  escalation: Hand,
  websearch: Globe,
} as const satisfies Record<string, LucideIcon>;

export type OwnTool = keyof typeof OWN_TOOL_ICONS;

const FEATURE_SERVERS: ReadonlySet<string> = new Set([
  'dispatch',
  'pages',
  'skills',
  'artifacts',
  'watch',
  'escalation',
  'websearch',
]);

/** Which of Vera's own tools a server of the tenant file is, or `null` when it is no tool of the installation's. */
export function ownToolOf(server: Record<string, any>): OwnTool | null {
  if (server.memory === 'personal' || server.memory === 'group') {
    return 'memory';
  }
  const name = typeof server.name === 'string' ? server.name : '';
  return FEATURE_SERVERS.has(name) ? (name as OwnTool) : null;
}
